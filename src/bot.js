'use strict';
const { TILE_BY_ID, pips, isDouble } = require('./game');

/**
 * Bot simples e guloso: prefere carroças e pedras pesadas (livra pontos da mão),
 * e tenta deixar nas pontas números que ele ainda tem.
 * Retorna a ação a executar: {type:'play', id, side} | {type:'draw'} | null
 */
function chooseMove(game, p) {
  if (game.turn !== p || game.roundOver || game.gameOver) return null;
  const options = game.playable(p);
  if (options.length === 0) {
    return game.boneyard.length > 0 ? { type: 'draw' } : null;
  }
  const hand = game.hands[p];
  const count = new Array(7).fill(0);
  for (const id of hand) {
    const t = TILE_BY_ID.get(id);
    count[t.a]++;
    if (t.b !== t.a) count[t.b]++;
  }
  let best = null;
  for (const o of options) {
    const t = TILE_BY_ID.get(o.id);
    for (const side of o.sides) {
      let newEnd = t.a;
      if (game.chain.length) {
        const v = side === 'L' ? game.ends.left : game.ends.right;
        newEnd = t.a === v ? t.b : t.a;
      }
      const score = (isDouble(t) ? 8 : 0) + pips(t) + count[newEnd] * 2 + Math.random() * 0.5;
      if (!best || score > best.score) best = { score, id: o.id, side };
    }
  }
  return { type: 'play', id: best.id, side: best.side };
}

module.exports = { chooseMove };
