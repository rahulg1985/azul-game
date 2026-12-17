/*
 * Azul bot test suite — plain Node, no dependencies.
 * Run: node test/bot.test.js   (exit code 0 = all pass)
 *
 * Bot-vs-bot full games for 2/3/4 players across difficulties, with
 * rules invariants checked after every move, plus difficulty sanity:
 * Hard must beat Easy head-to-head, Medium must beat Easy.
 */
'use strict';

const E = require('../js/engine.js');
const Bot = require('../js/bot.js');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (err) {
    failed++;
    failures.push(name + ': ' + err.message);
    console.log('  FAIL ' + name + ' — ' + err.message);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// Deterministic RNG for reproducible sims.
function mulberry(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tileTotal(state) {
  let n = state.bag.length + state.lid.length + state.center.length;
  state.factories.forEach(f => { n += f.length; });
  state.players.forEach(p => {
    p.patternLines.forEach(l => { n += l.length; });
    n += p.floor.filter(t => t !== E.FIRST).length;
    p.wall.forEach(row => row.forEach(cell => { if (cell) n++; }));
  });
  return n;
}

function checkInvariants(state) {
  assert(tileTotal(state) === 100,
    'tile conservation: expected 100, got ' + tileTotal(state));
  state.players.forEach((p, pi) => {
    assert(p.score >= 0, 'player ' + pi + ' score below zero');
    assert(p.floor.length <= E.FLOOR_SIZE, 'floor overfull');
    p.patternLines.forEach((line, r) => {
      assert(line.length <= r + 1, 'pattern line ' + r + ' overfull');
      assert(line.every(t => t === line[0]), 'pattern line ' + r + ' mixed colors');
      if (line.length) {
        const col = E.wallColumnFor(r, line[0]);
        assert(!p.wall[r][col], 'line color already on wall row ' + r);
      }
    });
  });
  if (state.phase === 'draft') {
    assert(state.currentPlayer >= 0 && state.currentPlayer < state.players.length,
      'currentPlayer out of range');
    const onTable = state.center.length +
      state.factories.reduce((a, f) => a + f.length, 0);
    assert(onTable > 0, 'draft phase with empty table (stuck game)');
  }
}

// Play one full bot-vs-bot game. difficulties: array per seat.
function playGame(difficulties, seed) {
  const names = difficulties.map((d, i) => d + '-' + i);
  const state = E.createGame(names, seed);
  const rng = mulberry(seed * 7919 + 13);
  let guard = 0;
  while (state.phase === 'draft') {
    assert(++guard < 3000, 'game did not finish within 3000 moves');
    const pi = state.currentPlayer;
    const move = Bot.chooseMove(state, pi, difficulties[pi], rng);
    assert(move, 'bot returned no move in draft phase');
    E.applyDraft(state, pi, move); // throws if illegal
    checkInvariants(state);
  }
  assert(state.phase === 'finished', 'game not finished');
  assert(Array.isArray(state.winners) && state.winners.length >= 1, 'no winners');
  assert(state.players.some(p => E.hasCompleteRow(p)),
    'finished without a complete wall row');
  state.players.forEach(p => {
    assert(Number.isFinite(p.score) && p.score >= 0 && p.score < 300,
      'insane final score ' + p.score);
  });
  return state;
}

const DIFFS = ['easy', 'medium', 'hard'];

for (const playerCount of [2, 3, 4]) {
  for (const diff of DIFFS) {
    test(playerCount + 'P all-' + diff + ': 25 full games, invariants hold', () => {
      for (let g = 0; g < 25; g++) {
        playGame(Array(playerCount).fill(diff), 1000 * playerCount + g * 17 + diff.length);
      }
    });
  }
}

test('mixed difficulties 4P: 25 full games', () => {
  for (let g = 0; g < 25; g++) {
    playGame(['easy', 'medium', 'hard', 'medium'], 555000 + g * 31);
  }
});

// Head-to-head win rate, seats swapped every other game so first-seat
// advantage cancels. Ties count half.
function headToHead(strong, weak, games) {
  let points = 0;
  for (let g = 0; g < games; g++) {
    const strongSeat = g % 2;
    const diffs = strongSeat === 0 ? [strong, weak] : [weak, strong];
    const state = playGame(diffs, 900000 + g * 101);
    if (state.winners.length === 2) points += 0.5;
    else if (state.winners[0] === strongSeat) points += 1;
  }
  return points / games;
}

let hardVsEasy, mediumVsEasy, hardVsMedium;
test('Hard beats Easy head-to-head (200 games, >60%)', () => {
  hardVsEasy = headToHead('hard', 'easy', 200);
  console.log('       hard win rate vs easy: ' + (hardVsEasy * 100).toFixed(1) + '%');
  assert(hardVsEasy > 0.60, 'hard win rate ' + hardVsEasy);
});

test('Medium beats Easy head-to-head (200 games, >55%)', () => {
  mediumVsEasy = headToHead('medium', 'easy', 200);
  console.log('       medium win rate vs easy: ' + (mediumVsEasy * 100).toFixed(1) + '%');
  assert(mediumVsEasy > 0.55, 'medium win rate ' + mediumVsEasy);
});

test('Hard is at least even with Medium (200 games, >=50%)', () => {
  hardVsMedium = headToHead('hard', 'medium', 200);
  console.log('       hard win rate vs medium: ' + (hardVsMedium * 100).toFixed(1) + '%');
  assert(hardVsMedium >= 0.50, 'hard win rate vs medium ' + hardVsMedium);
});

test('chooseMove returns null only when no moves exist', () => {
  const state = E.createGame(['A', 'B'], 42);
  const move = Bot.chooseMove(state, state.currentPlayer, 'hard', mulberry(1));
  assert(move && move.source && move.color && move.dest !== undefined,
    'malformed move');
  state.phase = 'finished';
  assert(Bot.chooseMove(state, 0, 'hard', mulberry(1)) === null,
    'expected null on finished game');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failures.length) {
  console.log(failures.join('\n'));
  process.exit(1);
}
