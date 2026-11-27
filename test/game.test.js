'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { DominoGame, ALL_TILES, makeRng, shuffle } = require('../src/game');
const { chooseMove } = require('../src/bot');

function assertInvariant(g) {
  const ids = g.allTileIds();
  assert.strictEqual(ids.length, 28, 'total de pedras deve ser 28');
  assert.strictEqual(new Set(ids).size, 28, 'nenhuma pedra duplicada');
  // a corrente precisa encaixar
  for (let i = 1; i < g.chain.length; i++) {
    assert.strictEqual(g.chain[i - 1].right, g.chain[i].left, 'corrente encaixada');
  }
}

function playGame(n, seed) {
  const g = new DominoGame(n, { seed });
  let actions = 0;
  while (!g.gameOver) {
    if (g.roundOver) {
      g.nextRound();
      assertInvariant(g);
      continue;
    }
    const mv = chooseMove(g, g.turn);
    assert.ok(mv, `bot precisa ter jogada (n=${n}, seed=${seed})`);
    const r = mv.type === 'draw' ? g.draw(g.turn) : g.play(g.turn, mv.id, mv.side);
    assert.ok(r.ok, r.error);
    assertInvariant(g);
    if (++actions > 100000) throw new Error('loop infinito');
  }
  return g;
}

test('28 pedras únicas', () => {
  assert.strictEqual(ALL_TILES.length, 28);
});

test('2000 partidas completas com bots mantêm o invariante (2, 3 e 4 jogadores)', () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const n = 2 + (seed % 3);
    const g = playGame(n, seed);
    assert.ok(g.scores.some((s) => s >= g.targetScore));
  }
});

test('mesma seed e mesmas jogadas reproduzem o mesmo estado', () => {
  const run = () => {
    const g = new DominoGame(4, { seed: 42 });
    for (let i = 0; i < 10 && !g.roundOver; i++) {
      const o = g.playable(g.turn)[0];
      g.play(g.turn, o.id, o.sides[0]);
    }
    return JSON.stringify(g.viewFor(0));
  };
  assert.strictEqual(run(), run());
});

test('embaralhamento uniforme (qui-quadrado, 4 itens, 24000 vezes)', () => {
  const rng = makeRng(1234);
  const counts = new Map();
  for (let i = 0; i < 24000; i++) {
    const k = shuffle([0, 1, 2, 3], rng).join('');
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  assert.strictEqual(counts.size, 24);
  let chi = 0;
  for (const c of counts.values()) chi += (c - 1000) ** 2 / 1000;
  assert.ok(chi < 41, `qui-quadrado ${chi.toFixed(1)} indica viés`);
});

test('1ª rodada começa com a maior carroça e exige essa pedra', () => {
  const g = new DominoGame(4, { seed: 7 });
  assert.strictEqual(g.requiredTile, '6-6'); // com 4 jogadores todas as pedras são distribuídas
  assert.ok(g.hands[g.turn].includes('6-6'));
  const wrong = g.hands[g.turn].find((id) => id !== '6-6');
  assert.strictEqual(g.play(g.turn, wrong).ok, false);
  assert.strictEqual(g.play(g.turn, '6-6').ok, true);
});

test('jogada fora da vez e pedra que não encaixa são recusadas sem alterar o estado', () => {
  const g = new DominoGame(4, { seed: 9 });
  g.play(g.turn, '6-6');
  const before = JSON.stringify(g.viewFor(0));
  const other = (g.turn + 1) % 4;
  assert.strictEqual(g.play(other, g.hands[other][0], 'L').ok, false);
  const bad = g.hands[g.turn].find((id) => !id.includes('6'));
  if (bad) assert.strictEqual(g.play(g.turn, bad, 'L').ok, false);
  assert.strictEqual(JSON.stringify(g.viewFor(0)), before);
});

test('pontuação de batida: carroça, lá-e-lô e cruzada', () => {
  const g = new DominoGame(2, { seed: 3 });
  const setup = (chain, hand) => {
    g.roundOver = null;
    g.scores = [0, 0];
    g.chain = chain;
    g.hands[0] = hand;
    g.turn = 0;
    g.requiredTile = null;
  };
  setup([{ id: '2-3', left: 2, right: 3 }], ['3-3']);
  g.play(0, '3-3', 'R');
  assert.strictEqual(g.roundOver.kind, 'carroça');
  assert.strictEqual(g.scores[0], 2);

  setup([{ id: '2-3', left: 2, right: 3 }], ['2-3']);
  g.discarded = [];
  g.play(0, '2-3', 'L');
  assert.strictEqual(g.roundOver.kind, 'lá-e-lô');
  assert.strictEqual(g.scores[0], 3);

  setup([{ id: '4-0', left: 4, right: 0 }, { id: '0-4', left: 0, right: 4 }], ['4-4']);
  g.play(0, '4-4', 'R');
  assert.strictEqual(g.roundOver.kind, 'cruzada');
  assert.strictEqual(g.scores[0], 4);
});

test('salvar e restaurar no meio da partida continua exatamente igual', () => {
  const a = new DominoGame(3, { seed: 99 });
  const step = (g) => {
    if (g.roundOver) return g.nextRound();
    const mv = chooseMove(g, g.turn);
    return mv.type === 'draw' ? g.draw(g.turn) : g.play(g.turn, mv.id, mv.side);
  };
  for (let i = 0; i < 25; i++) step(a);
  const b = DominoGame.fromJSON(JSON.parse(JSON.stringify(a)));
  assert.strictEqual(JSON.stringify(b), JSON.stringify(a));
  // jogadas determinísticas (1ª opção) nos dois: estados seguem idênticos, inclusive o embaralhamento
  const det = (g) => {
    if (g.gameOver) return;
    if (g.roundOver) return g.nextRound();
    const o = g.playable(g.turn)[0];
    return o ? g.play(g.turn, o.id, o.sides[0]) : g.draw(g.turn);
  };
  for (let i = 0; i < 200; i++) { det(a); det(b); }
  assert.strictEqual(JSON.stringify(b), JSON.stringify(a));
  assertInvariant(b);
});
