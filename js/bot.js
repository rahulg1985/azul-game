/*
 * Azul — computer opponent ("Vs Computer" mode).
 *
 * Rule-based move scoring: every legal draft (source x color x
 * destination) is scored by a heuristic that values completing pattern
 * lines, wall adjacency and the points a completed line will score,
 * and charges for floor-line penalties and overflow. Hard also values
 * denying opponents the tiles they need and not handing them a juicy
 * center pile. No AI API, no network — runs instantly, offline.
 *
 * Pure logic like js/engine.js: browser global window.AzulBot, and
 * Node module.exports for test/bot.test.js.
 */
(function (global) {
  'use strict';

  var E = (typeof module !== 'undefined' && module.exports)
    ? require('./engine.js')
    : global.AzulEngine;

  var BOT_NAMES = ['Robo', 'Tila', 'Mosaic'];

  // Tiles still on the table (factories + center) — a proxy for how
  // late in the round we are. Late in the round, starting a big new
  // pattern line is worth less: it cannot complete this round.
  function tilesOnTable(state) {
    var n = state.center.length;
    state.factories.forEach(function (f) { n += f.length; });
    return n;
  }

  function countColor(tiles, color) {
    var n = 0;
    tiles.forEach(function (t) { if (t === color) n++; });
    return n;
  }

  // Marginal floor penalty (a negative number) of adding `count` more
  // entries to a floor line that already holds `floorLen` entries.
  function floorPenaltyDelta(floorLen, count) {
    var total = 0;
    for (var i = 0; i < count; i++) {
      var idx = floorLen + i;
      if (idx < E.FLOOR_SIZE) total += E.FLOOR_PENALTIES[idx];
      // Past the end of the floor line tiles break into the lid: free.
    }
    return total;
  }

  // Wall as it will look at wall-tiling if every currently-complete
  // pattern line tiles — used to value adjacency/score of a line that
  // this move would complete.
  function projectedWall(player) {
    var wall = player.wall.map(function (row) { return row.slice(); });
    for (var r = 0; r < 5; r++) {
      var line = player.patternLines[r];
      if (line.length === r + 1) {
        wall[r][E.wallColumnFor(r, line[0])] = true;
      }
    }
    return wall;
  }

  function wallNeighbors(wall, row, col) {
    var n = 0;
    if (row > 0 && wall[row - 1][col]) n++;
    if (row < 4 && wall[row + 1][col]) n++;
    if (col > 0 && wall[row][col - 1]) n++;
    if (col < 4 && wall[row][col + 1]) n++;
    return n;
  }

  // How close the wall is to the end-game bonuses around (row, col):
  // completing a row/column/color is worth real points at game end.
  function bonusProgress(wall, row, col, color) {
    var rowFilled = 0, colFilled = 0, colorFilled = 0;
    for (var c = 0; c < 5; c++) if (wall[row][c]) rowFilled++;
    for (var r = 0; r < 5; r++) if (wall[r][col]) colFilled++;
    for (var rr = 0; rr < 5; rr++) {
      for (var cc = 0; cc < 5; cc++) {
        if (E.wallColor(rr, cc) === color && wall[rr][cc]) colorFilled++;
      }
    }
    var v = 0;
    if (rowFilled === 4) v += 2.2;        // completes a row (+2, ends game)
    else v += rowFilled * 0.18;
    if (colFilled === 4) v += 4.5;        // completes a column (+7)
    else v += colFilled * 0.45;
    if (colorFilled === 4) v += 6.0;      // completes a color (+10)
    else v += colorFilled * 0.55;
    return v;
  }

  // Score one candidate move for `playerIdx`. Higher is better.
  // difficulty: 'easy' | 'medium' | 'hard' (easy still uses this for
  // its occasional decent pick; hard adds opponent-aware terms).
  function scoreMove(state, playerIdx, move, difficulty) {
    var player = state.players[playerIdx];
    var sourceTiles = move.source.kind === 'factory'
      ? state.factories[move.source.index]
      : state.center;
    var taken = countColor(sourceTiles, move.color);
    var takesMarker = move.source.kind === 'center' && state.centerHasMarker;
    var floorLen = player.floor.length + (takesMarker ? 1 : 0);

    var score = 0;

    // First-player marker: -1 on the floor, but leading next round is
    // worth more than a point (first pick of fresh factories).
    if (takesMarker) score += difficulty === 'hard' ? 2.6 : 1.8;

    if (move.dest === 'floor') {
      // Dumping straight to the floor: only ever good for a single
      // tile that fits nowhere, or to deny an opponent (hard, below).
      score += floorPenaltyDelta(floorLen, taken) * 2.3;
      score -= taken * 1.1;
    } else {
      var row = move.dest;
      var line = player.patternLines[row];
      var space = (row + 1) - line.length;
      var placed = Math.min(taken, space);
      var overflow = taken - placed;
      var completes = placed === space;
      var col = E.wallColumnFor(row, move.color);
      var wall = projectedWall(player);

      // Tiles that land on the line are progress; exact fits and
      // completing a line are the heart of Azul scoring.
      score += placed * 1.55;
      if (completes) {
        wall[row][col] = true;
        var pts = E.scorePlacement(wall, row, col);
        score += 5.5 + pts * 2.6;
        score += bonusProgress(wall, row, col, move.color);
        // Completing the last empty cell of a wall row ends the game:
        // great when ahead, bad when behind (hard only — medium does
        // not track the race).
        if (difficulty === 'hard') {
          var rowFull = wall[row].every(Boolean);
          if (rowFull) {
            var myScore = player.score + pts;
            var bestOther = Math.max.apply(null, state.players
              .filter(function (_, i) { return i !== playerIdx; })
              .map(function (p) { return p.score; }));
            score += myScore >= bestOther ? 4 : -5;
          }
        }
      } else {
        // Partial line: value the fill fraction and the wall cell it
        // is heading for (adjacency it will score with later).
        var fillAfter = (line.length + placed) / (row + 1);
        score += fillAfter * 2.4;
        score += wallNeighbors(wall, row, col) * 0.85;
        score += bonusProgress(wall, row, col, move.color) * 0.35;
        // Continuing a line already started beats starting a new one
        // (the tiles already there are committed to this color).
        if (line.length > 0) score += 1.1;
        // Late in the round a big fresh line cannot complete; its
        // tiles wait a full round, so discount it.
        if (line.length === 0 && tilesOnTable(state) <= 12) {
          score -= row * 0.55;
        }
        // Small lines complete (and score) far more often.
        score += (4 - row) * 0.22;
      }
      if (overflow > 0) {
        score += floorPenaltyDelta(floorLen, overflow) * 2.3;
        score -= overflow * 0.9;
      }
    }

    if (difficulty === 'hard') {
      score += hardTerms(state, playerIdx, move, taken);
    }
    return score;
  }

  // Opponent-aware terms for Hard: deny completions, don't feed the
  // center, and grab the marker before someone else does.
  function hardTerms(state, playerIdx, move, taken) {
    var score = 0;

    // Tiles of this color that would remain available to opponents
    // after this move (other factories + center, accounting for the
    // factory leftovers this move pushes into the center).
    var remaining = {};
    E.COLORS.forEach(function (c) { remaining[c] = countColor(state.center, c); });
    state.factories.forEach(function (f, i) {
      f.forEach(function (t) { remaining[t]++; });
    });
    remaining[move.color] -= taken;

    state.players.forEach(function (opp, oi) {
      if (oi === playerIdx) return;
      for (var r = 0; r < 5; r++) {
        var line = opp.patternLines[r];
        if (!line.length || line.length === r + 1) continue;
        var need = (r + 1) - line.length;
        var color = line[0];
        // Opponent is about to complete this line with tiles on the
        // table — taking their color away (so too few remain) denies
        // them the completion this round.
        if (color === move.color && need <= taken + remaining[color] &&
            remaining[color] < need) {
          score += 1.5 + (5 - r) * 0.25;
        }
      }
    });

    // Factory leftovers slide into the center: handing the next
    // player a big single-color pile they can use is a gift.
    if (move.source.kind === 'factory') {
      var leftovers = {};
      state.factories[move.source.index].forEach(function (t) {
        if (t !== move.color) leftovers[t] = (leftovers[t] || 0) + 1;
      });
      Object.keys(leftovers).forEach(function (color) {
        if (leftovers[color] >= 3) score -= (leftovers[color] - 2) * 0.5;
        // Worse if an opponent is waiting for exactly that color.
        state.players.forEach(function (opp, oi) {
          if (oi === playerIdx) return;
          for (var r = 0; r < 5; r++) {
            var line = opp.patternLines[r];
            if (line.length && line[0] === color &&
                (r + 1) - line.length <= leftovers[color] + countColor(state.center, color)) {
              score -= 0.9;
            }
          }
        });
      });
    }

    // Taking from the center late, when the marker is still there,
    // also denies everyone else the lead next round.
    if (move.source.kind === 'center' && state.centerHasMarker &&
        tilesOnTable(state) <= 14) {
      score += 0.8;
    }
    return score;
  }

  // Every legal move: each draft option x each legal destination
  // (pattern lines that accept the color, plus the floor).
  function allMoves(state, playerIdx) {
    var moves = [];
    E.legalMoves(state, playerIdx).forEach(function (draft) {
      for (var row = 0; row < 5; row++) {
        if (E.isLineLegal(state, playerIdx, draft.color, row)) {
          moves.push({ source: draft.source, color: draft.color, dest: row });
        }
      }
      moves.push({ source: draft.source, color: draft.color, dest: 'floor' });
    });
    return moves;
  }

  // Choose a move. rng: function returning [0,1) (injectable for
  // deterministic tests; defaults to Math.random).
  function chooseMove(state, playerIdx, difficulty, rng) {
    rng = rng || Math.random;
    difficulty = difficulty || 'medium';
    var moves = allMoves(state, playerIdx);
    if (!moves.length) return null;

    if (difficulty === 'easy') {
      // Same scoring as Medium but with heavy noise: it picks moves
      // that look decent, often misses the best tile, and never
      // blocks. In sims Medium beats it ~3 games in 4 — beatable,
      // not broken.
      var bestEasy = null;
      var bestEasyScore = -Infinity;
      moves.forEach(function (m) {
        var s = scoreMove(state, playerIdx, m, 'medium') + rng() * 16;
        if (s > bestEasyScore) { bestEasyScore = s; bestEasy = m; }
      });
      return bestEasy;
    }

    var noise = difficulty === 'hard' ? 0.25 : 2.6;
    var best = null;
    var bestScore = -Infinity;
    moves.forEach(function (m) {
      var s = scoreMove(state, playerIdx, m, difficulty) + rng() * noise;
      if (s > bestScore) { bestScore = s; best = m; }
    });
    return best;
  }

  var AzulBot = {
    BOT_NAMES: BOT_NAMES,
    chooseMove: chooseMove,
    scoreMove: scoreMove,
    allMoves: allMoves
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AzulBot;
  }
  global.AzulBot = AzulBot;
})(typeof window !== 'undefined' ? window : globalThis);
