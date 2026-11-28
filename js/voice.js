/*
 * Azul — in-room voice chat (WebRTC mesh, Firebase RTDB signaling)
 * plus a hold-to-talk BROADCAST channel that reaches every player in
 * the room, including players who are not in the voice call.
 *
 * Exposes window.AzulVoice. Call audio flows directly peer-to-peer
 * between the 2–4 players in a room (full mesh); Firebase only carries
 * the signaling (offers/answers/ICE) and voice presence, under:
 *
 *   rooms/{code}/voice/members/{playerIdx} = { name, muted, mic, ts }
 *   rooms/{code}/voice/signals/{toIdx}/{pushId} = { from, kind, data }
 *
 * The lower player index always initiates the peer connection, which
 * keeps offer/answer glare impossible without extra negotiation logic.
 * ICE uses Google's public STUN servers; there is no TURN relay, so a
 * small minority of very strict networks may not connect audio (the
 * game itself is unaffected).
 *
 * ONE-WAY AUDIO SELF-HEALING (v79): mobile browsers — iOS Safari above
 * all — can silently end or system-mute the local mic track mid-call
 * (audio-session interruptions), and a negotiation can also complete
 * without a live track attached. Before v79 both states were permanent:
 * that player kept hearing everyone but nobody could hear them, which
 * is exactly what the host hit in a 3-player game on 2026-11-27. A
 * health loop now verifies every few seconds that (a) my mic track is
 * alive and unmuted, re-acquiring the microphone and swapping the new
 * track onto every peer connection when it is not, and (b) every peer
 * connection actually carries my live track and a live remote track,
 * renegotiating (or asking the initiator to re-offer) when one does
 * not. One-way audio now heals itself within seconds.
 *
 * BROADCAST (v79): holding the broadcast button captures the mic as
 * short (~0.3s) self-contained WAV chunks streamed through Firebase:
 *
 *   rooms/{code}/broadcast/live/{playerIdx} = { name, ts }
 *   rooms/{code}/broadcast/chunks/{pushId} = { from, name, seq, ts, data }
 *
 * Every device in the room watches that channel (whether or not it is
 * in the voice call) and plays chunks back-to-back through the shared
 * WebAudio context. A player who is in the call AND already connected
 * to the broadcaster skips the broadcast copy — they hear the live
 * call audio, so there is no echo or doubling. Releasing the button
 * stops capture at once and clears the live flag and queued chunks.
 * Privacy rule (same as v78 voice): when the app tears voice down for
 * a hidden page, broadcast is cut too — nothing is sent or played
 * until the player deliberately acts again (Reconnect / hold the
 * broadcast button).
 *
 * Playback: remote audio is routed through ONE shared WebAudio context
 * (MediaStreamSource -> GainNode -> destination). On iOS, a plain
 * <audio> element carrying WebRTC audio is routed to the quiet earpiece
 * receiver while the mic is live; WebAudio output goes to the loud
 * speaker, which is what players expect. The <audio> element is kept
 * per peer as a fallback sink for browsers where the WebAudio route is
 * unavailable, and the speaker toggle drives the gain (or the element's
 * muted flag on the fallback path).
 */
(function () {
  'use strict';

  var ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' }
    ]
  };
  var STALE_MS = 90000; // presence older than this counts as gone
  var HEALTH_MS = 3000; // audio health-check cadence
  var RENEG_MIN_MS = 8000; // min gap between renegotiations per peer

  var S = {
    active: false,
    joining: false,
    joinSeq: 0,
    blocked: false, // mic permission denied / unavailable on last attempt
    code: null,
    myIdx: -1,
    myName: '',
    stream: null,
    muted: false,
    speakerOn: true,
    ctx: null,     // shared AudioContext for playback + speaking meters
    members: {},   // idx -> { name, muted, mic, ts }
    pcs: {},       // idx -> RTCPeerConnection
    audioEls: {},  // idx -> <audio> (fallback sink)
    nodes: {},     // idx -> { source, gain } WebAudio playback route
    routed: {},    // idx -> true when the WebAudio route carries the audio
    iceQueue: {},  // idx -> [candidate] waiting for a remote description
    analysers: {}, // idx|'me' -> { ctx, node }
    speaking: {},  // idx|'me' -> true
    membersRef: null,
    membersHandler: null,
    signalsRef: null,
    signalsHandler: null,
    hbTimer: null,
    speakTimer: null,
    healthTimer: null,
    lastReneg: {},   // idx -> ms timestamp of last renegotiation
    mutedStrikes: 0, // consecutive health checks with a system-muted mic
    lastMicFix: 0,
    micFixing: false,
    onChange: function () {},
    onError: function () {}
  };

  // ------------------------------------------------------------ broadcast --
  var BC_CHUNK_MS = 300;        // capture chunk cadence
  var BC_FRESH_MS = 6000;       // ignore chunks older than this on arrival
  var BC_LIVE_STALE_MS = 7000;  // live flag older than this counts as gone
  var BC_SAMPLE_RATE = 16000;   // WAV chunks are small: 16kHz mono 16-bit

  var B = {
    code: null,        // room code for the broadcast feed (set on room entry)
    myIdx: -1,
    myName: '',
    feedOn: false,     // watching live flags + chunks
    cut: false,        // privacy cut: no sending or receiving until cleared
    broadcasting: false,
    live: {},          // idx -> name of players broadcasting right now
    seq: 0,
    capStream: null,   // broadcast-only mic stream (when not in the call)
    capSource: null,
    capNode: null,
    capGain: null,
    capSamples: [],    // [Float32Array] captured, not yet sent
    capCount: 0,
    capRate: 44100,
    chunkTimer: null,
    liveHbTimer: null,
    cleanupTimer: null,
    liveRef: null,
    liveHandler: null,
    chunksRef: null,
    chunksHandler: null,
    attachTs: 0,       // feed attach time; older chunks are history, skip
    nextPlayTime: 0,   // WebAudio playback cursor for gapless chunks
    wasMuted: false    // call-mute state to restore after broadcasting
  };
  S.bc = B; // exposed via _state for diagnostics/tests

  function db() { return window.firebase.database(); }
  function vRef(path) { return db().ref('rooms/' + S.code + '/voice/' + path); }
  function bcRef(path) { return db().ref('rooms/' + B.code + '/broadcast/' + path); }
  function now() { return Date.now(); }

  // One shared AudioContext for every voice stream. Created lazily —
  // before the first user gesture it starts out suspended and the app's
  // pointerdown unlock (unlockAudio) resumes it.
  function actx() {
    if (S.ctx) return S.ctx;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      S.ctx = new AC();
      S.ctx.onstatechange = function () {
        if (window.AzulAudioLog) window.AzulAudioLog('Voice sound engine: ' + S.ctx.state);
      };
      if (window.AzulAudioLog) window.AzulAudioLog('Voice sound engine: ' + S.ctx.state);
    } catch (e) { S.ctx = null; }
    return S.ctx;
  }

  function snapshot() {
    var members = Object.keys(S.members).map(function (k) {
      var idx = parseInt(k, 10);
      var pc = S.pcs[idx];
      return {
        idx: idx,
        name: S.members[k].name,
        muted: !!S.members[k].muted,
        mic: S.members[k].mic !== false,
        speaker: S.members[k].speaker !== false,
        speaking: !!S.speaking[idx],
        connected: !!pc && pc.connectionState === 'connected',
        me: idx === S.myIdx
      };
    }).sort(function (a, b) { return a.idx - b.idx; });
    if (S.active) {
      var haveMe = members.some(function (m) { return m.me; });
      if (!haveMe) {
        members.push({
          idx: S.myIdx, name: S.myName, muted: S.muted, mic: !!S.stream,
          speaker: S.speakerOn,
          speaking: !!S.speaking.me, connected: true, me: true
        });
        members.sort(function (a, b) { return a.idx - b.idx; });
      }
    }
    var bcLive = {};
    Object.keys(B.live).forEach(function (k) { bcLive[k] = B.live[k]; });
    return {
      active: S.active,
      joining: S.joining,
      blocked: S.blocked,
      hasMic: !!S.stream,
      muted: S.muted,
      speakerOn: S.speakerOn,
      myIdx: S.active ? S.myIdx : B.myIdx,
      members: members,
      broadcasting: B.broadcasting,
      bcLive: bcLive,
      bcCut: B.cut,
      bcWatching: B.feedOn
    };
  }

  function emit() { S.onChange(snapshot()); }

  function send(toIdx, kind, data) {
    vRef('signals/' + toIdx).push({ from: S.myIdx, kind: kind, data: data })
      .catch(function () { /* peer may have left; harmless */ });
  }

  // ------------------------------------------------------------ presence --
  function heartbeat() {
    if (!S.active) return;
    vRef('members/' + S.myIdx).update({
      muted: S.muted,
      mic: !!S.stream,
      speaker: S.speakerOn,
      ts: window.firebase.database.ServerValue.TIMESTAMP
    }).catch(function () { /* ignore */ });
  }

  function listenMembers() {
    S.membersRef = vRef('members');
    S.membersHandler = function (snap) {
      var val = snap.val() || {};
      var fresh = {};
      Object.keys(val).forEach(function (k) {
        var m = val[k];
        if (m && m.ts && now() - m.ts < STALE_MS) fresh[k] = m;
      });
      S.members = fresh;
      // Connect to / disconnect from peers as membership changes.
      connectToEligiblePeers();
      Object.keys(S.pcs).forEach(function (k) {
        if (!fresh[k]) closePeer(parseInt(k, 10));
      });
      emit();
    };
    S.membersRef.on('value', S.membersHandler);
  }

  // ------------------------------------------------------------ signaling --
  function listenSignals() {
    S.signalsRef = vRef('signals/' + S.myIdx);
    // Clear anything stale from a previous crashed session.
    S.signalsRef.remove().catch(function () { /* ignore */ });
    S.signalsHandler = function (snap) {
      var msg = snap.val();
      snap.ref.remove().catch(function () { /* ignore */ });
      if (!msg || typeof msg.from !== 'number') return;
      handleSignal(msg.from, msg.kind, msg.data);
    };
    S.signalsRef.on('child_added', S.signalsHandler);
  }

  function handleSignal(from, kind, data) {
    if (!S.active) return;
    if (kind === 'offer') {
      var existing = S.pcs[from];
      if (existing && existing.signalingState === 'have-local-offer' && S.myIdx < from) {
        return; // glare: my own offer is in flight and I am the initiator — mine wins
      }
      if (existing && (existing.connectionState === 'closed' || existing.connectionState === 'failed')) {
        closePeer(from);
        existing = null;
      }
      var pc = existing || startPeer(from, false);
      pc.setRemoteDescription(new RTCSessionDescription(data))
        .then(function () { return drainIce(from); })
        .then(function () { return pc.createAnswer(); })
        .then(function (ans) { return pc.setLocalDescription(ans); })
        .then(function () { send(from, 'answer', pc.localDescription.toJSON()); })
        .catch(function () { /* negotiation raced a leave — health loop retries */ });
    } else if (kind === 'answer') {
      var pcA = S.pcs[from];
      if (pcA && pcA.signalingState === 'have-local-offer') {
        pcA.setRemoteDescription(new RTCSessionDescription(data))
          .then(function () { return drainIce(from); })
          .catch(function () { /* ignore */ });
      }
    } else if (kind === 'want-offer') {
      // The peer's connection is missing a track and it cannot offer
      // (I am the designated initiator) — send a fresh offer.
      if (S.myIdx < from) {
        if (S.pcs[from]) { S.lastReneg[from] = 0; renegotiate(from); }
        else if (S.stream) startPeer(from, true);
      }
    } else if (kind === 'ice' && data) {
      var pcI = S.pcs[from];
      if (pcI && pcI.remoteDescription) {
        pcI.addIceCandidate(new RTCIceCandidate(data)).catch(function () {});
      } else {
        (S.iceQueue[from] = S.iceQueue[from] || []).push(data);
      }
    }
  }

  function drainIce(idx) {
    var pc = S.pcs[idx];
    var q = S.iceQueue[idx] || [];
    S.iceQueue[idx] = [];
    return Promise.all(q.map(function (c) {
      return pc.addIceCandidate(new RTCIceCandidate(c)).catch(function () {});
    }));
  }

  // Connect only when both sides can actually do audio: I need my mic
  // stream, and the peer's presence must not say mic:false (a member who
  // joined without a mic flips to mic:true when their mic lands, which
  // re-fires the members listener and connects us then).
  function connectToEligiblePeers() {
    if (!S.stream) return;
    Object.keys(S.members).forEach(function (k) {
      var idx = parseInt(k, 10);
      if (idx === S.myIdx || S.pcs[idx]) return;
      if (S.members[k].mic === false) return;
      if (S.myIdx < idx) startPeer(idx, true); // lower index initiates
    });
  }

  // ------------------------------------------------------- track health --
  function myTrack() {
    if (!S.stream) return null;
    var tracks = S.stream.getAudioTracks();
    return tracks.length ? tracks[0] : null;
  }

  // Make sure peer connection `idx` carries my CURRENT live mic track.
  // Returns true when the sender set changed and a renegotiation is
  // needed (a replaceTrack swap does not need one).
  function ensureLocalTrack(idx) {
    var pc = S.pcs[idx];
    if (!pc || !S.stream) return false;
    var track = myTrack();
    if (!track || track.readyState !== 'live') return false;
    var senders = [];
    try { senders = pc.getSenders ? pc.getSenders() : []; } catch (e) { senders = []; }
    var mine = null;
    for (var i = 0; i < senders.length; i++) {
      if (senders[i].track && senders[i].track.kind === 'audio') { mine = senders[i]; break; }
    }
    if (!mine) {
      try { pc.addTrack(track, S.stream); return true; } catch (e) { return false; }
    }
    if (mine.track !== track) {
      if (mine.replaceTrack) {
        mine.replaceTrack(track).catch(function () { /* health loop retries */ });
        return false;
      }
      try { pc.removeTrack(mine); } catch (e) { /* ignore */ }
      try { pc.addTrack(track, S.stream); } catch (e) { /* ignore */ }
      return true;
    }
    return false;
  }

  // Re-run negotiation with a peer so track changes take effect. Only
  // the lower index offers; the other side asks for an offer instead,
  // preserving the no-glare rule.
  function renegotiate(idx) {
    var pc = S.pcs[idx];
    if (!pc || !S.active) return;
    if (S.lastReneg[idx] && now() - S.lastReneg[idx] < RENEG_MIN_MS) return;
    if (S.myIdx < idx) {
      if (pc.signalingState !== 'stable') return;
      S.lastReneg[idx] = now();
      pc.createOffer()
        .then(function (offer) { return pc.setLocalDescription(offer); })
        .then(function () { send(idx, 'offer', pc.localDescription.toJSON()); })
        .catch(function () { /* ignore */ });
    } else {
      S.lastReneg[idx] = now();
      send(idx, 'want-offer', {});
    }
  }

  // The mic track died or was system-muted (iOS interruption): grab a
  // fresh microphone and swap the new track onto every peer connection.
  async function fixMic() {
    if (S.micFixing || !S.active) return;
    if (now() - S.lastMicFix < RENEG_MIN_MS) return;
    S.lastMicFix = now();
    S.micFixing = true;
    try {
      var stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      if (!S.active) {
        stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
        return;
      }
      var old = S.stream;
      S.stream = stream;
      if (old && old !== stream) {
        old.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      }
      var track = myTrack();
      if (track && S.muted) track.enabled = false;
      unwatchSpeaking('me');
      watchSpeaking('me', stream);
      Object.keys(S.pcs).forEach(function (k) {
        var idx = parseInt(k, 10);
        if (ensureLocalTrack(idx)) renegotiate(idx);
      });
      S.mutedStrikes = 0;
      heartbeat();
      emit();
    } catch (err) {
      if (S.active) { S.blocked = true; emit(); }
    } finally {
      S.micFixing = false;
    }
  }

  // Periodic proof that audio is flowing BOTH ways on every peer
  // connection — and repair when it is not. This is what turns the
  // old permanent one-way-audio failures into a few seconds of silence.
  function healthCheck() {
    if (!S.active) return;
    var track = myTrack();
    if (S.stream && (!track || track.readyState === 'ended')) { fixMic(); return; }
    if (track && track.muted && !S.muted) {
      // The OS muted my mic (interruption) although I did not. Give it
      // one cycle to recover on its own, then re-acquire.
      S.mutedStrikes++;
      if (S.mutedStrikes >= 2) { fixMic(); return; }
    } else {
      S.mutedStrikes = 0;
    }
    Object.keys(S.pcs).forEach(function (k) {
      var idx = parseInt(k, 10);
      var pc = S.pcs[idx];
      if (!pc || pc.connectionState === 'closed' || pc.connectionState === 'failed') return;
      var changed = ensureLocalTrack(idx);
      var noRemote = false;
      if (pc.connectionState === 'connected' && !S.audioEls[idx] &&
          S.members[idx] && S.members[idx].mic !== false) {
        var hasRemote = false;
        try {
          hasRemote = (pc.getReceivers ? pc.getReceivers() : []).some(function (r) {
            return r.track && r.track.kind === 'audio' && r.track.readyState === 'live';
          });
        } catch (e) { hasRemote = true; }
        noRemote = !hasRemote;
      }
      if (changed || noRemote) renegotiate(idx);
    });
  }

  function startHealth() {
    if (!S.healthTimer) S.healthTimer = setInterval(healthCheck, HEALTH_MS);
  }

  // ---------------------------------------------------------------- peers --
  function startPeer(idx, initiator) {
    if (S.pcs[idx]) return S.pcs[idx];
    var pc = new RTCPeerConnection(ICE_CONFIG);
    S.pcs[idx] = pc;
    S.iceQueue[idx] = S.iceQueue[idx] || [];
    if (S.stream) ensureLocalTrack(idx);
    pc.onicecandidate = function (ev) {
      if (ev.candidate) send(idx, 'ice', ev.candidate.toJSON());
    };
    pc.ontrack = function (ev) {
      if (ev.streams && ev.streams[0]) attachAudio(idx, ev.streams[0]);
    };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'disconnected' && S.active && S.myIdx < idx) {
        // Transient network wobble (common when a phone switches
        // Wi-Fi/cellular): ask ICE to re-negotiate instead of dropping.
        setTimeout(function () {
          if (S.pcs[idx] !== pc || pc.connectionState !== 'disconnected' || !S.active) return;
          try {
            if (pc.restartIce) pc.restartIce();
            pc.createOffer({ iceRestart: true })
              .then(function (offer) { return pc.setLocalDescription(offer); })
              .then(function () { send(idx, 'offer', pc.localDescription.toJSON()); })
              .catch(function () { /* ignore */ });
          } catch (e) { /* ignore */ }
        }, 2500);
      }
      if (pc.connectionState === 'failed') {
        closePeer(idx);
        // The initiator retries while the peer is still in voice.
        if (S.active && S.members[idx] && S.myIdx < idx) {
          setTimeout(function () {
            if (S.active && S.members[idx] && !S.pcs[idx]) startPeer(idx, true);
          }, 1600);
        }
      }
      emit();
    };
    if (initiator) {
      pc.createOffer()
        .then(function (offer) { return pc.setLocalDescription(offer); })
        .then(function () { send(idx, 'offer', pc.localDescription.toJSON()); })
        .catch(function () { /* ignore */ });
    }
    emit();
    return pc;
  }

  function closePeer(idx) {
    var pc = S.pcs[idx];
    if (pc) { try { pc.close(); } catch (e) { /* ignore */ } }
    delete S.pcs[idx];
    delete S.iceQueue[idx];
    delete S.lastReneg[idx];
    detachAudio(idx);
  }

  // ---------------------------------------------------------------- audio --
  function playEl(el) {
    try {
      var p = el.play();
      if (p && p.catch) p.catch(function () { /* retried on next tap / timer */ });
    } catch (e) { /* ignore */ }
  }

  function attachAudio(idx, stream) {
    detachAudio(idx);
    // Fallback sink. Kept rendered (1px, transparent) rather than
    // display:none — some mobile browsers refuse to play hidden media.
    var el = document.createElement('audio');
    el.autoplay = true;
    el.setAttribute('playsinline', '');
    el.srcObject = stream;
    el.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;' +
      'opacity:.01;pointer-events:none;z-index:-1;';
    document.body.appendChild(el);
    S.audioEls[idx] = el;

    // Primary route: WebAudio -> loud speaker (see file header).
    var routed = false;
    try {
      var ctx = actx();
      if (ctx) {
        var source = ctx.createMediaStreamSource(stream);
        var gain = ctx.createGain();
        gain.gain.value = S.speakerOn ? 1 : 0;
        source.connect(gain);
        gain.connect(ctx.destination);
        var an = ctx.createAnalyser();
        an.fftSize = 256;
        source.connect(an);
        S.nodes[idx] = { source: source, gain: gain };
        S.analysers[idx] = { ctx: ctx, node: an };
        if (!S.speakTimer) S.speakTimer = setInterval(pollSpeaking, 220);
        routed = true;
      }
    } catch (e) { routed = false; }
    S.routed[idx] = routed;

    // When the WebAudio route carries the sound, the element stays
    // muted (it just keeps the stream warm); otherwise the element IS
    // the speaker and obeys the speaker toggle.
    el.muted = routed ? true : !S.speakerOn;
    el.volume = 1;
    playEl(el);
    // Autoplay policies can hold element playback until the user taps;
    // retry a few times so the fallback path recovers on its own.
    [600, 1500, 3000].forEach(function (d) {
      setTimeout(function () {
        if (S.audioEls[idx] === el && el.paused) playEl(el);
        var c = S.ctx;
        if (c && c.state === 'suspended') { /* resumes on next tap */ }
      }, d);
    });
  }

  function detachAudio(idx) {
    var n = S.nodes[idx];
    if (n) {
      try { n.source.disconnect(); } catch (e) { /* ignore */ }
      try { n.gain.disconnect(); } catch (e) { /* ignore */ }
      delete S.nodes[idx];
    }
    delete S.routed[idx];
    var el = S.audioEls[idx];
    if (el) { try { el.srcObject = null; el.remove(); } catch (e) { /* ignore */ } }
    delete S.audioEls[idx];
    unwatchSpeaking(idx);
  }

  // Autoplay policies can hold remote audio until the user taps; the app
  // calls this on pointerdown so the first move tap also unlocks sound.
  // It also resumes the shared playback context — the call runs inside
  // the tap, which is exactly the gesture iOS requires.
  function unlockAudio() {
    var ctx = actx();
    if (ctx && ctx.state === 'suspended') {
      try { var rp = ctx.resume(); if (rp && rp.catch) rp.catch(function () {}); } catch (e) { /* ignore */ }
    }
    Object.keys(S.audioEls).forEach(function (k) {
      var el = S.audioEls[k];
      if (el && el.paused) playEl(el);
    });
  }

  // Speaker on/off: silences (or restores) everyone's voice on THIS
  // device only — the mic keeps sending. Drives the WebAudio gain on
  // the primary route and the element mute on the fallback route.
  function setSpeaker(on) {
    S.speakerOn = !!on;
    Object.keys(S.nodes).forEach(function (k) {
      var n = S.nodes[k];
      if (n && n.gain) {
        try { n.gain.gain.value = S.speakerOn ? 1 : 0; } catch (e) { /* ignore */ }
      }
    });
    Object.keys(S.audioEls).forEach(function (k) {
      var el = S.audioEls[k];
      if (el) el.muted = S.routed[k] ? true : !S.speakerOn;
    });
    if (S.active) heartbeat(); // others see my speaker state in their list
    emit();
  }

  // ------------------------------------------------------------- speaking --
  function watchSpeaking(key, stream) {
    // Local mic meter only — remote meters are wired in attachAudio.
    try {
      var ctx = actx();
      if (!ctx) return;
      var node = ctx.createAnalyser();
      node.fftSize = 256;
      ctx.createMediaStreamSource(stream).connect(node);
      S.analysers[key] = { ctx: ctx, node: node };
      if (!S.speakTimer) {
        S.speakTimer = setInterval(pollSpeaking, 220);
      }
    } catch (e) { /* speaking indicator is decorative */ }
  }

  function unwatchSpeaking(key) {
    delete S.analysers[key];
    if (S.speaking[key]) { delete S.speaking[key]; emit(); }
  }

  function pollSpeaking() {
    var changed = false;
    Object.keys(S.analysers).forEach(function (key) {
      var a = S.analysers[key];
      var data = new Uint8Array(a.node.frequencyBinCount);
      a.node.getByteFrequencyData(data);
      var sum = 0;
      for (var i = 0; i < data.length; i++) sum += data[i];
      var loud = sum / data.length > 14;
      var k = key === 'me' ? 'me' : parseInt(key, 10);
      if (!!S.speaking[k] !== loud) { S.speaking[k] = loud; changed = true; }
    });
    if (changed) emit();
  }

  // -------------------------------------------------------------- lifecycle --
  async function join(code, myIdx, myName) {
    if (S.active && S.code === code && S.myIdx === myIdx && S.stream) return;
    if (S.joining) return;
    // Already present in this room but mic-less (blocked earlier): a fresh
    // call just retries the microphone, keeping the existing presence.
    var resumeMicOnly = S.active && S.code === code && S.myIdx === myIdx;
    if (S.active && !resumeMicOnly) leave();
    var seq = ++S.joinSeq;
    S.joining = true;
    S.blocked = false;
    actx(); // create the playback context as early as possible
    emit();
    try {
      if (!resumeMicOnly) {
        var ready = false;
        try { ready = await window.AzulOnline.init(); } catch (e) { ready = false; }
        if (seq !== S.joinSeq) return;
        if (!ready || !window.firebase) throw new Error('Voice is unavailable right now.');
        S.code = code; S.myIdx = myIdx; S.myName = myName;
        S.active = true;
        var myRef = vRef('members/' + myIdx);
        await myRef.set({
          name: myName, muted: S.muted, mic: false, speaker: S.speakerOn,
          ts: window.firebase.database.ServerValue.TIMESTAMP
        });
        if (seq !== S.joinSeq) return;
        myRef.onDisconnect().remove();
        vRef('signals/' + myIdx).onDisconnect().remove();
        S.hbTimer = setInterval(heartbeat, 20000);
        listenMembers();
        listenSignals();
        // Broadcast identity follows the voice identity in this room;
        // a deliberate (re)join also lifts a broadcast privacy cut.
        if (B.code === code) {
          B.myIdx = myIdx; B.myName = myName;
          if (B.cut) { B.cut = false; attachBcFeed(); }
        }
      }
      S.joining = false;
      startHealth();
      emit();
      await acquireMic(seq);
    } catch (err) {
      if (seq !== S.joinSeq) return;
      S.joining = false;
      if (!S.active) S.blocked = true;
      emit();
      throw err;
    }
  }

  async function acquireMic(seq) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      S.blocked = true;
      emit();
      throw new Error('This browser cannot share a microphone here.');
    }
    var stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    } catch (err) {
      if (seq === S.joinSeq) { S.blocked = true; emit(); }
      throw err;
    }
    if (seq !== S.joinSeq) {
      // Left the room while the mic prompt was up — drop the stream.
      stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      return;
    }
    S.stream = stream;
    S.blocked = false;
    unlockAudio(); // mic grant counts as engagement — wake playback up
    watchSpeaking('me', stream);
    vRef('members/' + S.myIdx).update({
      mic: true, ts: window.firebase.database.ServerValue.TIMESTAMP
    }).catch(function () { /* ignore */ });
    connectToEligiblePeers();
    // Peers negotiated before this mic landed (possible when an offer
    // arrived early) get my track now, with a renegotiation to match.
    Object.keys(S.pcs).forEach(function (k) {
      var idx = parseInt(k, 10);
      if (ensureLocalTrack(idx)) renegotiate(idx);
    });
    emit();
  }

  function leave() {
    S.joinSeq++;
    if (S.hbTimer) { clearInterval(S.hbTimer); S.hbTimer = null; }
    if (S.healthTimer) { clearInterval(S.healthTimer); S.healthTimer = null; }
    if (S.speakTimer) { clearInterval(S.speakTimer); S.speakTimer = null; }
    if (S.membersRef && S.membersHandler) S.membersRef.off('value', S.membersHandler);
    if (S.signalsRef && S.signalsHandler) S.signalsRef.off('child_added', S.signalsHandler);
    Object.keys(S.pcs).forEach(function (k) { closePeer(parseInt(k, 10)); });
    Object.keys(S.audioEls).forEach(function (k) { detachAudio(parseInt(k, 10)); });
    Object.keys(S.nodes).forEach(function (k) { detachAudio(parseInt(k, 10)); });
    unwatchSpeaking('me');
    if (S.stream) {
      S.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      S.stream = null;
    }
    if (S.active && S.code) {
      try {
        var myRef = vRef('members/' + S.myIdx);
        myRef.onDisconnect().cancel();
        myRef.remove().catch(function () { /* ignore */ });
        var inbox = vRef('signals/' + S.myIdx);
        inbox.onDisconnect().cancel();
        inbox.remove().catch(function () { /* ignore */ });
      } catch (e) { /* ignore */ }
    }
    S.active = false;
    S.joining = false;
    S.members = {};
    S.speaking = {};
    S.lastReneg = {};
    S.mutedStrikes = 0;
    S.membersRef = null; S.membersHandler = null;
    S.signalsRef = null; S.signalsHandler = null;
    // The call is gone, so any in-flight broadcast capture goes with
    // it — but the broadcast FEED stays up: receiving broadcasts does
    // not require being in the call.
    if (B.broadcasting) stopBroadcast();
    emit();
  }

  function setMuted(muted) {
    S.muted = !!muted;
    if (S.stream) {
      S.stream.getAudioTracks().forEach(function (t) { t.enabled = !S.muted; });
    }
    if (S.active) heartbeat();
    emit();
  }

  // Seat indices can shift in the lobby — re-key presence and peers.
  function updateIdentity(newIdx) {
    if (!S.active || newIdx === S.myIdx) return;
    var code = S.code, name = S.myName;
    leave();
    if (B.code === code) watchBroadcast(code, newIdx, name);
    join(code, newIdx, name).catch(function () { /* UI shows Enable state */ });
  }

  // ============================================================ BROADCAST ==
  function bcIdentity() {
    if (B.code) return { code: B.code, idx: B.myIdx, name: B.myName };
    if (S.active && S.code) return { code: S.code, idx: S.myIdx, name: S.myName };
    return null;
  }

  // Called by the app when a room is entered (whether or not voice is
  // joined): start watching the room's broadcast channel.
  function watchBroadcast(code, idx, name) {
    if (B.feedOn && B.code === code && B.myIdx === idx) { B.myName = name; return; }
    detachBcFeed();
    if (B.broadcasting) stopBroadcast();
    B.code = code; B.myIdx = idx; B.myName = name;
    B.cut = false;
    var tryAttach = function () {
      if (B.code !== code || B.cut) return;
      if (window.firebase) attachBcFeed();
    };
    if (window.AzulOnline && window.AzulOnline.init) {
      window.AzulOnline.init().then(function (ok) { if (ok) tryAttach(); }).catch(function () { /* ignore */ });
    }
    tryAttach();
    emit();
  }

  function unwatchBroadcast() {
    if (B.broadcasting) stopBroadcast();
    detachBcFeed();
    B.code = null; B.myIdx = -1; B.myName = '';
    B.cut = false;
    B.live = {};
    emit();
  }

  // Privacy teardown (hidden page / screen lock): stop sending AND
  // receiving broadcasts until the player deliberately acts again.
  function cutBroadcast() {
    if (B.broadcasting) stopBroadcast();
    B.cut = true;
    detachBcFeed();
    B.live = {};
    emit();
  }

  function attachBcFeed() {
    if (B.feedOn || !B.code || B.cut || !window.firebase) return;
    B.feedOn = true;
    B.attachTs = now();
    B.nextPlayTime = 0;
    B.liveRef = bcRef('live');
    B.liveHandler = function (snap) {
      var val = snap.val() || {};
      var fresh = {};
      Object.keys(val).forEach(function (k) {
        var m = val[k];
        if (m && m.ts && now() - m.ts < BC_LIVE_STALE_MS) fresh[k] = m.name || 'Someone';
      });
      var changed = JSON.stringify(fresh) !== JSON.stringify(B.live);
      B.live = fresh;
      if (changed) emit();
    };
    B.liveRef.on('value', B.liveHandler);
    B.chunksRef = bcRef('chunks');
    B.chunksHandler = function (snap) {
      var chunk = snap.val();
      if (chunk) handleBcChunk(chunk);
    };
    B.chunksRef.on('child_added', B.chunksHandler);
    emit();
  }

  function detachBcFeed() {
    if (B.liveRef && B.liveHandler) { try { B.liveRef.off('value', B.liveHandler); } catch (e) { /* ignore */ } }
    if (B.chunksRef && B.chunksHandler) { try { B.chunksRef.off('child_added', B.chunksHandler); } catch (e) { /* ignore */ } }
    B.liveRef = null; B.liveHandler = null;
    B.chunksRef = null; B.chunksHandler = null;
    B.feedOn = false;
  }

  function handleBcChunk(chunk) {
    if (B.cut || !B.feedOn) return;
    if (typeof chunk.from !== 'number' || !chunk.data) return;
    if (chunk.from === B.myIdx) return; // never play my own broadcast back
    if (chunk.ts && now() - chunk.ts > BC_FRESH_MS) return; // stale history
    if (chunk.ts && chunk.ts < B.attachTs - 500) return; // from before I arrived
    if (typeof document !== 'undefined' && document.hidden) return; // privacy: silent while hidden
    // Already hearing this player live through the voice call? Then the
    // broadcast copy would double/echo — skip it.
    var pc = S.pcs[chunk.from];
    if (S.active && pc && pc.connectionState === 'connected') return;
    playBcChunk(chunk.data);
  }

  function playBcChunk(b64) {
    var ctx = actx();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      try { var rp = ctx.resume(); if (rp && rp.catch) rp.catch(function () {}); } catch (e) { /* ignore */ }
    }
    var buf;
    try { buf = b64ToBuf(b64); } catch (e) { return; }
    ctx.decodeAudioData(buf).then(function (decoded) {
      if (B.cut || !B.feedOn) return;
      var src = ctx.createBufferSource();
      src.buffer = decoded;
      src.connect(ctx.destination);
      var startAt = Math.max(ctx.currentTime + 0.08, B.nextPlayTime || 0);
      src.start(startAt);
      B.nextPlayTime = startAt + decoded.duration;
    }).catch(function () { /* undecodable chunk — drop it */ });
  }

  // Hold-to-talk: capture starts on press, stops on release.
  function startBroadcast() {
    return startBroadcastInner().then(function (v) {
      B.starting = false;
      return v;
    }, function (e) {
      B.starting = false;
      throw e;
    });
  }

  async function startBroadcastInner() {
    var id = bcIdentity();
    if (!id) throw new Error('Broadcast is only available in an online room.');
    if (B.broadcasting || B.starting) return;
    B.starting = true;
    B.holdReleased = false;
    if (B.cut) {
      // A deliberate hold is the manual action that lifts the privacy
      // cut for the broadcast channel (same rule as Reconnect for voice).
      B.cut = false;
      attachBcFeed();
    }
    if (!B.feedOn) attachBcFeed();
    if (!window.firebase) throw new Error('Broadcast is unavailable right now.');
    var stream = null;
    if (S.stream && myTrack() && myTrack().readyState === 'live') {
      stream = S.stream; // reuse the call microphone
    } else {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('This browser cannot share a microphone here.');
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      B.capStream = stream;
    }
    B.starting = false;
    if (B.broadcasting || B.holdReleased) {
      // A second press raced us, or the button was already released
      // (e.g. while the mic prompt was up) — drop the stream, stay off.
      if (B.capStream === stream) {
        stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
        B.capStream = null;
      }
      return;
    }
    var ctx = actx();
    if (!ctx || !ctx.createScriptProcessor) {
      if (B.capStream) { B.capStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } }); B.capStream = null; }
      throw new Error('Broadcast is not supported in this browser.');
    }
    unlockAudio();
    // If the call mic is muted, the broadcast must still be heard:
    // unmute the track for the duration of the hold, restore after.
    B.wasMuted = !!(S.stream && S.stream === stream && S.muted);
    if (B.wasMuted) {
      stream.getAudioTracks().forEach(function (t) { t.enabled = true; });
    }
    B.capRate = ctx.sampleRate || 44100;
    B.capSamples = [];
    B.capCount = 0;
    try {
      B.capSource = ctx.createMediaStreamSource(stream);
      B.capNode = ctx.createScriptProcessor(4096, 1, 1);
      B.capGain = ctx.createGain();
      B.capGain.gain.value = 0; // capture only — never play my own mic back
      B.capNode.onaudioprocess = function (ev) {
        try {
          var data = ev.inputBuffer.getChannelData(0);
          B.capSamples.push(new Float32Array(data));
          B.capCount += data.length;
        } catch (e) { /* ignore */ }
      };
      B.capSource.connect(B.capNode);
      B.capNode.connect(B.capGain);
      B.capGain.connect(ctx.destination);
    } catch (e) {
      B.capSource = null; B.capNode = null; B.capGain = null;
      if (B.capStream) { B.capStream.getTracks().forEach(function (t) { try { t.stop(); } catch (err) { /* ignore */ } }); B.capStream = null; }
      throw new Error('Broadcast is not supported in this browser.');
    }
    B.broadcasting = true;
    B.seq = 0;
    var liveRef = bcRef('live/' + id.idx);
    liveRef.set({
      name: id.name, ts: window.firebase.database.ServerValue.TIMESTAMP
    }).catch(function () { /* ignore */ });
    try { liveRef.onDisconnect().remove(); } catch (e) { /* ignore */ }
    B.liveHbTimer = setInterval(function () {
      bcRef('live/' + id.idx).update({
        ts: window.firebase.database.ServerValue.TIMESTAMP
      }).catch(function () { /* ignore */ });
    }, 2000);
    B.chunkTimer = setInterval(flushBcChunk, BC_CHUNK_MS);
    B.cleanupTimer = setInterval(sweepBcChunks, 2000);
    emit();
  }

  function flushBcChunk(force) {
    if (!B.broadcasting) return;
    if (B.capCount < B.capRate * (force ? 0.05 : 0.18)) return; // wait for a fuller chunk
    var total = B.capCount;
    var flat = new Float32Array(total);
    var off = 0;
    B.capSamples.forEach(function (part) { flat.set(part, off); off += part.length; });
    B.capSamples = [];
    B.capCount = 0;
    var id = bcIdentity();
    if (!id) return;
    var wav = encodeWav(flat, B.capRate);
    bcRef('chunks').push({
      from: id.idx,
      name: id.name,
      seq: ++B.seq,
      ts: window.firebase.database.ServerValue.TIMESTAMP,
      data: bufToB64(wav)
    }).catch(function () { /* a lost chunk is a brief blip, not an error */ });
  }

  // Keep the shared chunk list tiny: drop my chunks once every player
  // has had a few seconds to play them.
  function sweepBcChunks() {
    var id = bcIdentity();
    if (!id || !B.chunksRef) return;
    bcRef('chunks').once('value').then(function (snap) {
      var val = snap.val() || {};
      Object.keys(val).forEach(function (k) {
        var c = val[k];
        if (c && c.from === id.idx && c.ts && now() - c.ts > BC_FRESH_MS) {
          bcRef('chunks/' + k).remove().catch(function () { /* ignore */ });
        }
      });
    }).catch(function () { /* ignore */ });
  }

  function stopBroadcast() {
    if (B.starting) { B.holdReleased = true; return; } // start aborts itself
    if (!B.broadcasting) return;
    flushBcChunk(true); // the last partial chunk carries the last words
    B.broadcasting = false;
    if (B.chunkTimer) { clearInterval(B.chunkTimer); B.chunkTimer = null; }
    if (B.liveHbTimer) { clearInterval(B.liveHbTimer); B.liveHbTimer = null; }
    if (B.cleanupTimer) { clearInterval(B.cleanupTimer); B.cleanupTimer = null; }
    if (B.capNode) { try { B.capNode.onaudioprocess = null; B.capNode.disconnect(); } catch (e) { /* ignore */ } B.capNode = null; }
    if (B.capSource) { try { B.capSource.disconnect(); } catch (e) { /* ignore */ } B.capSource = null; }
    if (B.capGain) { try { B.capGain.disconnect(); } catch (e) { /* ignore */ } B.capGain = null; }
    if (B.capStream) {
      B.capStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      B.capStream = null;
    }
    if (B.wasMuted && S.stream) {
      S.stream.getAudioTracks().forEach(function (t) { t.enabled = false; });
    }
    B.wasMuted = false;
    B.capSamples = [];
    B.capCount = 0;
    var id = bcIdentity();
    if (id && window.firebase) {
      try {
        var liveRef = bcRef('live/' + id.idx);
        liveRef.onDisconnect().cancel();
        liveRef.remove().catch(function () { /* ignore */ });
      } catch (e) { /* ignore */ }
      // Remove my queued chunks so nobody replays a finished broadcast.
      bcRef('chunks').once('value').then(function (snap) {
        var val = snap.val() || {};
        Object.keys(val).forEach(function (k) {
          if (val[k] && val[k].from === id.idx) {
            bcRef('chunks/' + k).remove().catch(function () { /* ignore */ });
          }
        });
      }).catch(function () { /* ignore */ });
    }
    emit();
  }

  // ------------------------------------------------------------- WAV codec --
  function encodeWav(samples, srcRate) {
    var ratio = srcRate / BC_SAMPLE_RATE;
    var outLen = Math.max(1, Math.floor(samples.length / ratio));
    var buf = new ArrayBuffer(44 + outLen * 2);
    var v = new DataView(buf);
    function wstr(off, str) {
      for (var i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i));
    }
    wstr(0, 'RIFF');
    v.setUint32(4, 36 + outLen * 2, true);
    wstr(8, 'WAVE');
    wstr(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);      // PCM
    v.setUint16(22, 1, true);      // mono
    v.setUint32(24, BC_SAMPLE_RATE, true);
    v.setUint32(28, BC_SAMPLE_RATE * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    wstr(36, 'data');
    v.setUint32(40, outLen * 2, true);
    for (var j = 0; j < outLen; j++) {
      var s = samples[Math.floor(j * ratio)] || 0;
      s = Math.max(-1, Math.min(1, s));
      v.setInt16(44 + j * 2, s < 0 ? Math.floor(s * 0x8000) : Math.floor(s * 0x7fff), true);
    }
    return buf;
  }

  function bufToB64(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    var CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(bin);
  }

  function b64ToBuf(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  window.AzulVoice = {
    join: join,
    leave: leave,
    setMuted: setMuted,
    setSpeaker: setSpeaker,
    updateIdentity: updateIdentity,
    unlockAudio: unlockAudio,
    watchBroadcast: watchBroadcast,
    unwatchBroadcast: unwatchBroadcast,
    startBroadcast: startBroadcast,
    stopBroadcast: stopBroadcast,
    cutBroadcast: cutBroadcast,
    isActive: function () { return S.active; },
    ctxState: function () { return S.ctx ? S.ctx.state : 'Not started yet'; },
    snapshot: snapshot,
    setCallbacks: function (cb) {
      if (cb.onChange) S.onChange = cb.onChange;
      if (cb.onError) S.onError = cb.onError;
    },
    _state: S // exposed for diagnostics/tests
  };
})();
