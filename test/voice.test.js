/* Azul voice.js logic harness v2 — Node vm, mocked Firebase RTDB + WebRTC.
 *
 * The mock RTCPeerConnection models SDP honestly: an offer/answer
 * snapshots the sender track ids AT CREATION TIME, and ontrack only
 * delivers tracks that were in the remote description. Renegotiation
 * re-delivers when the track set changes.
 *
 * Scenarios:
 *   A  sequential join host, guest1, guest2 (the reported setup)
 *   B  host mic resolves slowly; guests join + get mics first
 *   C  guest2 joins late
 *   D  transient ICE 'disconnected' on host->guest1 after connect
 *   E  host mic track DIES mid-call (iOS interruption) -> must recover
 *   E2 host pc loses its sender -> health repair must restore it
 *   F  broadcast: non-voice player hears it, in-call player not doubled,
 *      host hears no self-echo, release stops it, privacy cut blocks it
 *   F2 broadcast from a player who never joined voice
 *
 * Usage: node mock-harness2.js [path-to-voice.js] [scenario letters]
 */
'use strict';
const fs = require('fs');
const vm = require('vm');

const VOICE_PATH = process.argv[2] || require('path').join(__dirname, '..', 'js', 'voice.js');
const ONLY = (process.argv[3] || 'ABCDEF').split('');
const voiceSrc = fs.readFileSync(VOICE_PATH, 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ fake RTDB --
function makeDb() {
  const root = {};
  const listeners = [];
  const TS = { '.sv': 'timestamp' };

  function getNode(path) {
    let n = root;
    for (const p of path.split('/').filter(Boolean)) {
      if (n == null || typeof n !== 'object') return undefined;
      n = n[p];
    }
    return n;
  }
  function setNode(path, val) {
    const parts = path.split('/').filter(Boolean);
    let n = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof n[parts[i]] !== 'object' || n[parts[i]] === null) n[parts[i]] = {};
      n = n[parts[i]];
    }
    if (val === null || val === undefined) delete n[parts[parts.length - 1]];
    else n[parts[parts.length - 1]] = val;
  }
  function resolveTs(v) {
    if (v === TS) return Date.now();
    if (Array.isArray(v)) return v.map(resolveTs);
    if (v && typeof v === 'object') {
      if (v['.sv'] === 'timestamp' && Object.keys(v).length === 1) return Date.now();
      const o = {};
      Object.keys(v).forEach((k) => { o[k] = resolveTs(v[k]); });
      return o;
    }
    return v;
  }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function snap(path) {
    const v = getNode(path);
    return { val: () => (v === undefined ? null : clone(v)), ref: new Ref(path), exists: () => v !== undefined };
  }
  function notify(changedPath) {
    setTimeout(() => {
      listeners.slice().forEach((L) => {
        if (L.event === 'value') {
          if (changedPath === L.path || changedPath.startsWith(L.path + '/') || L.path.startsWith(changedPath + '/')) L.cb(snap(L.path));
        } else if (L.event === 'child_added') {
          const cur = getNode(L.path) || {};
          Object.keys(cur).forEach((k) => {
            if (!L.seen[k]) {
              L.seen[k] = true;
              const cv = cur[k];
              L.cb({ val: () => clone(cv), ref: new Ref(L.path + '/' + k), key: k });
            }
          });
          Object.keys(L.seen).forEach((k) => { if (!(k in cur)) delete L.seen[k]; });
        }
      });
    }, 0);
  }

  class Ref {
    constructor(path) { this.path = path; this.key = path.split('/').filter(Boolean).pop() || null; }
    child(p) { return new Ref(this.path + '/' + p); }
    set(v) { setNode(this.path, clone(resolveTs(v === undefined ? null : v))); notify(this.path); return Promise.resolve(); }
    update(v) {
      const cur = getNode(this.path) || {};
      setNode(this.path, Object.assign({}, cur, resolveTs(v)));
      notify(this.path);
      return Promise.resolve();
    }
    remove() { setNode(this.path, null); notify(this.path); return Promise.resolve(); }
    push(v) {
      const key = 'push' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      const r = new Ref(this.path + '/' + key);
      if (v !== undefined) { setNode(r.path, clone(resolveTs(v))); notify(this.path); }
      const p = Promise.resolve(r);
      p.ref = r;
      return p;
    }
    on(event, cb) {
      const L = { path: this.path, event, cb, seen: {} };
      listeners.push(L);
      if (event === 'value') setTimeout(() => cb(snap(this.path)), 0);
      if (event === 'child_added') {
        const cur = getNode(this.path) || {};
        Object.keys(cur).forEach((k) => {
          L.seen[k] = true;
          setTimeout(() => cb({ val: () => clone(cur[k]), ref: new Ref(this.path + '/' + k), key: k }), 0);
        });
      }
      return cb;
    }
    off(event, cb) {
      for (let i = listeners.length - 1; i >= 0; i--) {
        if (listeners[i].path === this.path && listeners[i].event === event && listeners[i].cb === cb) listeners.splice(i, 1);
      }
    }
    onDisconnect() { return { remove: () => Promise.resolve(), cancel: () => Promise.resolve() }; }
    once() { return Promise.resolve(snap(this.path)); }
  }

  const firebase = {
    database: Object.assign(() => ({ ref: (p) => new Ref(p) }), { ServerValue: { TIMESTAMP: TS } })
  };
  return { firebase, root };
}

// ------------------------------------------------------------- mock RTC --
let pcRegistry = [];
let streamSeq = 0;
const trackStreamMap = {}; // trackId -> MockStream (for replaceTrack delivery)
class MockTrack {
  constructor(owner, id) { this.kind = 'audio'; this.id = id; this.readyState = 'live'; this.enabled = true; this.muted = false; this._owner = owner; }
  stop() { this.readyState = 'ended'; }
}
class MockStream {
  constructor(owner) {
    streamSeq++;
    this.id = 'stream-' + owner + '-' + streamSeq;
    this._tracks = [new MockTrack(owner, 'track-' + owner + '-' + streamSeq)];
    trackStreamMap[this._tracks[0].id] = this;
    this.__level = 120;
  }
  getTracks() { return this._tracks.slice(); }
  getAudioTracks() { return this._tracks.slice(); }
}
class MockPC {
  constructor() {
    this._senders = [];
    this.localDescription = null;
    this.remoteDescription = null;
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this._remoteTracks = [];
    pcRegistry.push(this);
  }
  addTrack(track, stream) {
    const pc = this;
    const s = {
      track, stream,
      replaceTrack: (t) => {
        s.track = t;
        // Model the real semantics: the paired receiver now carries the
        // new track (same transceiver) and ontrack re-fires with its stream.
        const peer = pcRegistry.find((p) => p !== pc && pc.localDescription && p.remoteDescription && p.remoteDescription.sdp === pc.localDescription.sdp);
        if (peer) {
          peer._remoteTracks = [{ id: t.id, kind: 'audio', readyState: 'live', muted: false }];
          const st = trackStreamMap[t.id];
          if (st && peer.ontrack) peer.ontrack({ streams: [st], track: peer._remoteTracks[0] });
        }
        return Promise.resolve();
      }
    };
    this._senders.push(s);
    return s;
  }
  removeTrack(sender) {
    const i = this._senders.indexOf(sender);
    if (i >= 0) this._senders.splice(i, 1);
  }
  getSenders() { return this._senders.slice(); }
  getReceivers() { return this._remoteTracks.map((t) => ({ track: t })); }
  _snapshot(type) {
    const tracks = this._senders.filter((s) => s.track.readyState === 'live').map((s) => s.track.id);
    const desc = { type, sdp: JSON.stringify({ tracks, n: Math.random() }), _tracks: tracks };
    desc.toJSON = function () { return { type: this.type, sdp: this.sdp }; };
    return desc;
  }
  createOffer() { return Promise.resolve(this._snapshot('offer')); }
  createAnswer() { return Promise.resolve(this._snapshot('answer')); }
  setLocalDescription(d) {
    this.localDescription = d;
    this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable';
    this._maybeConnect();
    return Promise.resolve();
  }
  setRemoteDescription(d) {
    const parsed = JSON.parse(d.sdp);
    this.remoteDescription = { type: d.type, sdp: d.sdp, _tracks: parsed.tracks };
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable';
    this._maybeConnect();
    return Promise.resolve();
  }
  _maybeConnect() {
    if (!this.localDescription || !this.remoteDescription) return;
    const peer = pcRegistry.find((p) => p !== this && p.localDescription && p.localDescription.sdp === this.remoteDescription.sdp);
    const delivered = this.remoteDescription._tracks || [];
    const curIds = this._remoteTracks.map((t) => t.id).join(',');
    const newIds = delivered.join(',');
    const wasConnected = this.connectionState === 'connected';
    this.connectionState = 'connected';
    this.iceConnectionState = 'connected';
    if (!wasConnected && this.onconnectionstatechange) this.onconnectionstatechange();
    if (peer && newIds !== curIds) {
      this._remoteTracks = delivered.map((id) => ({ id, kind: 'audio', readyState: 'live', muted: false }));
      const sender = peer._senders.find((s) => delivered.includes(s.track.id));
      if (sender && this.ontrack) this.ontrack({ streams: [sender.stream], track: this._remoteTracks[0] });
    }
    if (peer && peer.connectionState !== 'connected') peer._maybeConnect();
  }
  addIceCandidate() { return Promise.resolve(); }
  restartIce() {}
  close() { this.connectionState = 'closed'; }
}

// ---------------------------------------------------------- client boot --
function makeClient(db, name, opts) {
  opts = opts || {};
  const t0 = Date.now();
  const ctx = {
    state: 'running',
    destination: {},
    __played: [],
    get currentTime() { return (Date.now() - t0) / 1000; },
    resume() { this.state = 'running'; return Promise.resolve(); },
    createMediaStreamSource(stream) {
      const node = {
        _stream: stream,
        connect(target) {
          if (target && target.getByteFrequencyData) {
            target.getByteFrequencyData = function (arr) {
              const lvl = stream.__level || 0;
              for (let i = 0; i < arr.length; i++) arr[i] = lvl;
            };
          }
          if (target && target.__isScript) target.__stream = stream;
        },
        disconnect() {}
      };
      return node;
    },
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; },
    createAnalyser() {
      return { fftSize: 256, frequencyBinCount: 128, getByteFrequencyData(arr) { for (let i = 0; i < arr.length; i++) arr[i] = 0; } };
    },
    createScriptProcessor() {
      return { __isScript: true, __stream: null, onaudioprocess: null, connect() {}, disconnect() {} };
    },
    decodeAudioData() { return Promise.resolve({ duration: 0.3 }); },
    createBufferSource() {
      const src = { buffer: null, connect() {}, start(when) { ctx.__played.push({ when: when || 0, at: ctx.currentTime }); } };
      return src;
    },
    onstatechange: null
  };
  let gumCalls = 0;
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Date, Math, JSON, Object, Array, Uint8Array, Float32Array,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    RTCPeerConnection: MockPC,
    RTCSessionDescription: class { constructor(d) { this.type = d.type; this.sdp = d.sdp; } toJSON() { return { type: this.type, sdp: this.sdp }; } },
    RTCIceCandidate: class { constructor(d) { Object.assign(this, d); } toJSON() { return {}; } },
    AudioContext: function () { return ctx; },
    navigator: {
      mediaDevices: {
        getUserMedia: () => new Promise((res) => setTimeout(() => { gumCalls++; res(new MockStream(name)); }, opts.micDelay || 10))
      }
    },
    document: {
      createElement: () => ({ style: {}, setAttribute() {}, play() { return Promise.resolve(); }, remove() {}, paused: false, muted: false, srcObject: null }),
      body: { appendChild() {} },
      hidden: false,
      addEventListener() {}
    },
    firebase: db.firebase
  };
  sandbox.window = sandbox;
  sandbox.window.AzulOnline = { init: () => Promise.resolve(true) };
  sandbox.window.firebase = db.firebase;
  vm.createContext(sandbox);
  vm.runInContext(voiceSrc, sandbox, { filename: 'voice.js' });
  return { name, sandbox, voice: sandbox.window.AzulVoice, ctx, gumCalls: () => gumCalls };
}

function pairMatrix(clients, order) {
  let fails = 0;
  const lines = [];
  for (const a of order) {
    for (const b of order) {
      if (a === b) continue;
      const A = clients[a], B = clients[b];
      const aIdx = order.indexOf(a), bIdx = order.indexOf(b);
      const pcAB = A.voice._state.pcs[bIdx];
      const pcBA = B.voice._state.pcs[aIdx];
      const aTrackId = A.voice._state.stream && A.voice._state.stream.getAudioTracks()[0].id;
      const aSends = pcAB && pcAB.getSenders().some((s) => s.track.id === aTrackId && s.track.readyState === 'live');
      const bRecv = pcBA && pcBA.getReceivers().some((r) => r.track.id === aTrackId);
      const bHeard = !!B.voice._state.speaking[aIdx];
      const ok = !!(aSends && bRecv && bHeard);
      if (!ok) fails++;
      lines.push(`    ${a} -> ${b}: senderLive=${!!aSends} receiverGotTrack=${!!bRecv} audioHeard=${bHeard} ${ok ? 'OK' : '<<< FAIL'}`);
    }
  }
  return { fails, lines };
}

async function meshScenario(label, setup, after) {
  pcRegistry = [];
  const db = makeDb();
  const code = 'ROOM' + label.replace(/[^A-Z0-9]/gi, '');
  const clients = {};
  const order = [];
  const mk = (n, o) => { clients[n] = makeClient(db, n, o); order.push(n); return clients[n]; };
  await setup(mk, code, clients);
  await sleep(900);
  let { fails, lines } = pairMatrix(clients, order);
  console.log(`  Scenario ${label}: ${fails === 0 ? 'ALL PAIRS OK' : fails + ' PAIR FAILURE(S)'}`);
  lines.forEach((l) => console.log(l));
  if (after) {
    const extra = await after(clients, order, code);
    fails += extra || 0;
  }
  Object.values(clients).forEach((c) => { try { c.voice.leave(); } catch (e) {} try { c.voice.unwatchBroadcast && c.voice.unwatchBroadcast(); } catch (e) {} });
  return fails;
}

// Drive a client's broadcast capture node with fake mic audio.
async function driveBroadcast(client, ms) {
  const t0 = Date.now();
  const samples = new Float32Array(4096).fill(0.4);
  while (Date.now() - t0 < ms) {
    const S = client.voice._state;
    const node = S.bc && S.bc.capNode;
    if (node && node.onaudioprocess) {
      node.onaudioprocess({ inputBuffer: { getChannelData: () => samples, sampleRate: 44100 } });
    }
    await sleep(90);
  }
}

(async () => {
  let totalFails = 0;
  const has = (c) => ONLY.includes(c);

  if (has('A')) totalFails += await meshScenario('A', async (mk, code) => {
    await mk('Host').voice.join(code, 0, 'Host');
    await mk('Guest1').voice.join(code, 1, 'Guest1');
    await mk('Guest2').voice.join(code, 2, 'Guest2');
  });
  if (has('B')) totalFails += await meshScenario('B', async (mk, code) => {
    const hp = mk('Host', { micDelay: 900 }).voice.join(code, 0, 'Host');
    await mk('Guest1').voice.join(code, 1, 'Guest1');
    await mk('Guest2').voice.join(code, 2, 'Guest2');
    await hp;
  });
  if (has('C')) totalFails += await meshScenario('C', async (mk, code) => {
    await mk('Host').voice.join(code, 0, 'Host');
    await mk('Guest1').voice.join(code, 1, 'Guest1');
    await sleep(700);
    await mk('Guest2').voice.join(code, 2, 'Guest2');
  });
  if (has('D')) totalFails += await meshScenario('D', async (mk, code) => {
    const h = mk('Host'); await h.voice.join(code, 0, 'Host');
    await mk('Guest1').voice.join(code, 1, 'Guest1');
    await mk('Guest2').voice.join(code, 2, 'Guest2');
    await sleep(700);
    const pc = h.voice._state.pcs[1];
    if (pc) { pc.connectionState = 'disconnected'; if (pc.onconnectionstatechange) pc.onconnectionstatechange(); }
    await sleep(3200);
  });

  if (has('E')) {
    totalFails += await meshScenario('E-mic-death', async (mk, code) => {
      await mk('Host').voice.join(code, 0, 'Host');
      await mk('Guest1').voice.join(code, 1, 'Guest1');
      await mk('Guest2').voice.join(code, 2, 'Guest2');
    }, async (clients, order) => {
      let f = 0;
      const H = clients.Host;
      const oldTrack = H.voice._state.stream.getAudioTracks()[0];
      // iOS-style interruption: track ends + stream goes silent.
      H.voice._state.stream.__level = 0;
      oldTrack.stop();
      console.log('    [E] host mic track killed; waiting for self-heal...');
      await sleep(9000);
      const newStream = H.voice._state.stream;
      const recovered = newStream && newStream !== null && newStream.getAudioTracks()[0].readyState === 'live' && newStream.getAudioTracks()[0].id !== oldTrack.id;
      console.log(`    [E] mic re-acquired with live new track: ${!!recovered} (gumCalls=${H.gumCalls()})`);
      if (!recovered) f++;
      const m = pairMatrix(clients, order);
      m.lines.forEach((l) => console.log(l));
      f += m.fails;
      console.log(`  Scenario E after heal: ${f === 0 ? 'RECOVERED' : f + ' FAILURE(S)'}`);
      return f;
    });
  }

  if (ONLY.includes('2')) { // E2: a pc that lost its sender must be repaired
    totalFails += await meshScenario('E2-sender-stripped', async (mk, code) => {
      await mk('Host').voice.join(code, 0, 'Host');
      await mk('Guest1').voice.join(code, 1, 'Guest1');
      await mk('Guest2').voice.join(code, 2, 'Guest2');
    }, async (clients, order) => {
      let f = 0;
      const H = clients.Host;
      const pc = H.voice._state.pcs[1];
      pc._senders.length = 0; // simulate a negotiation that lost the mic track
      console.log('    [E2] host->Guest1 sender stripped; waiting for health repair...');
      await sleep(9000);
      const restored = pc.getSenders().some((s) => s.track.readyState === 'live');
      console.log(`    [E2] sender restored: ${restored}`);
      if (!restored) f++;
      const m = pairMatrix(clients, order);
      m.lines.forEach((l) => console.log(l));
      f += m.fails;
      console.log(`  Scenario E2 after repair: ${f === 0 ? 'REPAIRED' : f + ' FAILURE(S)'}`);
      return f;
    });
  }

  if (has('F')) {
    // Broadcast scenarios use their own client set (Guest2 never joins voice).
    pcRegistry = [];
    const db = makeDb();
    const code = 'ROOMF';
    const H = makeClient(db, 'Host');
    const G1 = makeClient(db, 'Guest1');
    const G2 = makeClient(db, 'Guest2');
    let f = 0;
    const check = (label, cond) => { console.log(`    [F] ${label}: ${cond ? 'OK' : '<<< FAIL'}`); if (!cond) f++; };
    try {
      await H.voice.join(code, 0, 'Host');
      await G1.voice.join(code, 1, 'Guest1');
      H.voice.watchBroadcast(code, 0, 'Host');
      G1.voice.watchBroadcast(code, 1, 'Guest1');
      G2.voice.watchBroadcast(code, 2, 'Guest2'); // never joins the voice call
      await sleep(800);
      await H.voice.startBroadcast();
      await driveBroadcast(H, 1600);
      await sleep(700);
      const g2Played = G2.ctx.__played.length;
      const g1Played = G1.ctx.__played.length;
      const hPlayed = H.ctx.__played.length;
      check('non-voice player HEARS broadcast (played chunks=' + g2Played + ')', g2Played >= 2);
      check('in-call player NOT doubled (played=' + g1Played + ')', g1Played === 0);
      check('broadcaster hears no self-echo (played=' + hPlayed + ')', hPlayed === 0);
      const live = G2.voice.snapshot().bcLive || {};
      check('receivers see who is broadcasting', Object.values(live).some((n) => /Host/.test(n)));
      H.voice.stopBroadcast();
      const g2CountAtStop = G2.ctx.__played.length;
      await driveBroadcast(H, 600);
      await sleep(900);
      check('release stops the broadcast', G2.ctx.__played.length <= g2CountAtStop + 0);
      const liveAfter = G2.voice.snapshot().bcLive || {};
      check('broadcasting indicator clears', !Object.values(liveAfter).some((n) => /Host/.test(n)));
      // Privacy cut: G2 cut -> host broadcasts again -> G2 hears nothing.
      G2.voice.cutBroadcast();
      await H.voice.startBroadcast();
      await driveBroadcast(H, 1200);
      await sleep(600);
      check('privacy cut blocks receiving', G2.ctx.__played.length <= g2CountAtStop);
      H.voice.stopBroadcast();
    } catch (e) {
      console.log('    [F] EXCEPTION', e && e.stack || e);
      f++;
    }
    console.log(`  Scenario F: ${f === 0 ? 'ALL OK' : f + ' FAILURE(S)'}`);
    totalFails += f;
    [H, G1, G2].forEach((c) => { try { c.voice.leave(); } catch (e) {} try { c.voice.unwatchBroadcast(); } catch (e) {} });
  }

  if (ONLY.includes('G')) { // F2: broadcaster never joined voice
    pcRegistry = [];
    const db = makeDb();
    const code = 'ROOMG';
    const A = makeClient(db, 'Solo1');
    const B = makeClient(db, 'Solo2');
    let f = 0;
    try {
      A.voice.watchBroadcast(code, 0, 'Solo1');
      B.voice.watchBroadcast(code, 1, 'Solo2');
      await sleep(500);
      await A.voice.startBroadcast();
      await driveBroadcast(A, 1500);
      await sleep(700);
      const played = B.ctx.__played.length;
      console.log(`    [F2] voice-less broadcaster -> voice-less listener played=${played}: ${played >= 2 ? 'OK' : '<<< FAIL'}`);
      if (played < 2) f++;
      A.voice.stopBroadcast();
    } catch (e) { console.log('    [F2] EXCEPTION', e && e.stack || e); f++; }
    console.log(`  Scenario F2: ${f === 0 ? 'ALL OK' : f + ' FAILURE(S)'}`);
    totalFails += f;
  }

  if (ONLY.includes('H')) { // release while the mic prompt is still pending
    pcRegistry = [];
    const db = makeDb();
    const code = 'ROOMH';
    const A = makeClient(db, 'Slow1', { micDelay: 1200 });
    const B = makeClient(db, 'Slow2');
    let f = 0;
    try {
      A.voice.watchBroadcast(code, 0, 'Slow1');
      B.voice.watchBroadcast(code, 1, 'Slow2');
      await sleep(400);
      const p = A.voice.startBroadcast().catch(() => {});
      await sleep(300);
      A.voice.stopBroadcast(); // finger released while prompt is up
      await p;
      await sleep(600);
      const notStarted = !A.voice.snapshot().broadcasting;
      console.log(`    [H] release-during-prompt aborts the start: ${notStarted ? 'OK' : '<<< FAIL'}`);
      if (!notStarted) f++;
      // And a normal hold afterwards still works (no stuck state).
      await A.voice.startBroadcast();
      await driveBroadcast(A, 1300);
      await sleep(600);
      const played = B.ctx.__played.length;
      const works = A.voice.snapshot().broadcasting && played >= 2;
      console.log(`    [H] later hold broadcasts normally (played=${played}): ${works ? 'OK' : '<<< FAIL'}`);
      if (!works) f++;
      A.voice.stopBroadcast();
    } catch (e) { console.log('    [H] EXCEPTION', e && e.stack || e); f++; }
    console.log(`  Scenario H: ${f === 0 ? 'ALL OK' : f + ' FAILURE(S)'}`);
    totalFails += f;
  }

  console.log(totalFails === 0 ? '\nHARNESS: ALL PASS' : `\nHARNESS: ${totalFails} FAILURE(S)`);
  process.exit(totalFails === 0 ? 0 : 1);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
