'use strict';
/**
 * Motor de regras do Dominó (regras brasileiras, duplo-seis, 28 pedras).
 *
 * - 2 a 4 jogadores, 7 pedras cada.
 * - 4 jogadores: duplas (assentos 0 e 2 contra 1 e 3), sem compra.
 * - 2 ou 3 jogadores: individual, compra no "dorme" quando não tem pedra que encaixe.
 * - 1ª rodada: começa quem tem a carroça de 6 (ou a maior carroça / maior pedra).
 *   Rodadas seguintes: começa quem venceu a anterior, com qualquer pedra.
 * - Pontuação da batida: simples 1, carroça 2, lá-e-lô 3, cruzada 4.
 *   Jogo travado: vence quem (dupla) tiver menos pontos na mão, 1 ponto.
 * - Partida termina quando alguém chega a `targetScore` (padrão 6).
 *
 * Invariante (testado): cada pedra está em exatamente um lugar
 * (mão de alguém, dorme ou mesa), e são sempre 28 no total.
 */

const HAND_SIZE = 7;
const MAX_PIP = 6;

function makeTiles() {
  const tiles = [];
  for (let a = 0; a <= MAX_PIP; a++) {
    for (let b = a; b <= MAX_PIP; b++) tiles.push({ id: `${a}-${b}`, a, b });
  }
  return tiles; // 28 pedras
}
const ALL_TILES = makeTiles();
const TILE_BY_ID = new Map(ALL_TILES.map((t) => [t.id, t]));

/** Gerador pseudoaleatório com seed (mulberry32), próprio do baralho. */
function mulberryStep(state) {
  const s = (state + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { state: s, value: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
}
function makeRng(seed) {
  let s = seed >>> 0;
  return function rng() {
    const r = mulberryStep(s);
    s = r.state;
    return r.value;
  };
}

/** Fisher-Yates com limite superior inclusivo (j em 0..i). */
function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const pips = (t) => t.a + t.b;
const isDouble = (t) => t.a === t.b;
const fits = (t, v) => t.a === v || t.b === v;

class DominoGame {
  /**
   * @param {number} numPlayers 2..4
   * @param {{seed?: number, targetScore?: number}} opts
   */
  constructor(numPlayers, opts = {}) {
    if (numPlayers < 2 || numPlayers > 4) throw new Error('2 a 4 jogadores');
    this.n = numPlayers;
    this.teamMode = numPlayers === 4;
    this.numTeams = this.teamMode ? 2 : numPlayers;
    this.targetScore = opts.targetScore ?? 6;
    this.rngState = (opts.seed ?? Math.random() * 2 ** 32) >>> 0; // estado salvo junto com o jogo
    this.scores = new Array(this.numTeams).fill(0);
    this.roundNumber = 0;
    this.lastWinner = null; // índice do jogador que venceu a última rodada
    this.lastStarter = null;
    this.gameOver = null;
    this.startRound();
  }

  random() {
    const r = mulberryStep(this.rngState);
    this.rngState = r.state;
    return r.value;
  }

  /** Estado completo (para salvar e restaurar depois de um reinício do servidor). */
  toJSON() {
    return { ...this };
  }

  static fromJSON(data) {
    const g = Object.create(DominoGame.prototype);
    Object.assign(g, JSON.parse(JSON.stringify(data)));
    return g;
  }

  teamOf(p) {
    return this.teamMode ? p % 2 : p;
  }

  startRound() {
    this.roundNumber++;
    const deck = shuffle(ALL_TILES.map((t) => t.id), () => this.random());
    this.hands = [];
    for (let p = 0; p < this.n; p++) this.hands.push(deck.splice(0, HAND_SIZE));
    this.boneyard = this.teamMode ? [] : deck;
    if (this.teamMode) this.discarded = deck; // 28 - 28 = 0 com 4 jogadores
    else this.discarded = [];
    this.chain = []; // [{id, left, right}] da ponta esquerda para a direita
    this.passes = 0;
    this.roundOver = null;
    this.lastMove = null;
    this.log = [];
    this.requiredTile = null;

    if (this.roundNumber === 1 || this.lastWinner === null) {
      const { player, tile } = this.findOpener();
      this.turn = player;
      this.requiredTile = tile;
    } else {
      this.turn = this.lastWinner;
    }
    this.lastStarter = this.turn;
    this.pushLog({ type: 'round', round: this.roundNumber, starter: this.turn });
  }

  /** Quem abre a 1ª rodada: carroça de 6, senão maior carroça, senão maior pedra. */
  findOpener() {
    let best = null;
    for (let p = 0; p < this.n; p++) {
      for (const id of this.hands[p]) {
        const t = TILE_BY_ID.get(id);
        const key = (isDouble(t) ? 100 : 0) + pips(t) * 10 + Math.max(t.a, t.b);
        if (!best || key > best.key) best = { key, player: p, tile: id };
      }
    }
    return best;
  }

  get ends() {
    if (this.chain.length === 0) return null;
    return { left: this.chain[0].left, right: this.chain[this.chain.length - 1].right };
  }

  /** Lista de jogadas válidas para o jogador: [{id, sides:['L','R']}] */
  playable(p) {
    if (this.roundOver || this.gameOver || p !== this.turn) return [];
    const hand = this.hands[p];
    if (this.chain.length === 0) {
      if (this.requiredTile) return hand.includes(this.requiredTile) ? [{ id: this.requiredTile, sides: ['L'] }] : [];
      return hand.map((id) => ({ id, sides: ['L'] }));
    }
    const { left, right } = this.ends;
    const out = [];
    for (const id of hand) {
      const t = TILE_BY_ID.get(id);
      const sides = [];
      if (fits(t, left)) sides.push('L');
      if (fits(t, right) && (left !== right || sides.length === 0)) sides.push('R');
      if (sides.length) out.push({ id, sides });
    }
    return out;
  }

  canPlayAny(p) {
    const hand = this.hands[p];
    if (this.chain.length === 0) return true;
    const { left, right } = this.ends;
    return hand.some((id) => {
      const t = TILE_BY_ID.get(id);
      return fits(t, left) || fits(t, right);
    });
  }

  /** Joga uma pedra. Valida tudo antes de alterar qualquer estado. */
  play(p, tileId, side = 'L') {
    if (this.gameOver) return this.err('A partida terminou.');
    if (this.roundOver) return this.err('A rodada terminou.');
    if (p !== this.turn) return this.err('Não é a sua vez.');
    const hand = this.hands[p];
    const idx = hand.indexOf(tileId);
    if (idx < 0) return this.err('Você não tem essa pedra.');
    const t = TILE_BY_ID.get(tileId);

    let placed;
    let endsBefore = this.ends;
    if (this.chain.length === 0) {
      if (this.requiredTile && tileId !== this.requiredTile) return this.err(`Comece com a pedra ${this.requiredTile.replace('-', '|')}.`);
      placed = { id: tileId, left: t.a, right: t.b };
    } else if (side === 'L') {
      const v = endsBefore.left;
      if (!fits(t, v)) return this.err('Essa pedra não encaixa na ponta esquerda.');
      placed = { id: tileId, left: t.a === v ? t.b : t.a, right: v };
    } else if (side === 'R') {
      const v = endsBefore.right;
      if (!fits(t, v)) return this.err('Essa pedra não encaixa na ponta direita.');
      placed = { id: tileId, left: v, right: t.a === v ? t.b : t.a };
    } else return this.err('Lado inválido.');

    // commit
    hand.splice(idx, 1);
    if (this.chain.length === 0 || side === 'L') this.chain.unshift(placed);
    else this.chain.push(placed);
    this.requiredTile = null;
    this.passes = 0;
    this.lastMove = { type: 'play', player: p, id: tileId, side: this.chain.length === 1 ? 'C' : side };
    this.pushLog({ type: 'play', player: p, id: tileId });

    if (hand.length === 0) {
      this.finishRoundBatida(p, t, endsBefore);
    } else {
      this.advanceTurn();
    }
    return { ok: true };
  }

  /** Compra uma pedra do dorme (só quando não tem jogada). */
  draw(p) {
    if (this.gameOver || this.roundOver) return this.err('Rodada encerrada.');
    if (p !== this.turn) return this.err('Não é a sua vez.');
    if (this.boneyard.length === 0) return this.err('O dorme está vazio.');
    if (this.canPlayAny(p)) return this.err('Você tem pedra para jogar.');
    const id = this.boneyard.pop();
    this.hands[p].push(id);
    this.lastMove = { type: 'draw', player: p };
    this.pushLog({ type: 'draw', player: p });
    // comprou a última pedra e ainda não encaixa: passa
    if (this.boneyard.length === 0 && !this.canPlayAny(p)) {
      this.passes++;
      this.pushLog({ type: 'pass', player: p });
      if (this.passes >= this.n) this.finishRoundBlocked();
      else this.advanceTurn();
    }
    return { ok: true, id };
  }

  /** Passa a vez para o próximo; passa automaticamente quem não pode jogar nem comprar. */
  advanceTurn() {
    for (let step = 0; step < this.n; step++) {
      this.turn = (this.turn + 1) % this.n;
      if (this.canPlayAny(this.turn) || this.boneyard.length > 0) return;
      // passa automaticamente
      this.passes++;
      this.pushLog({ type: 'pass', player: this.turn });
      if (this.passes >= this.n) return this.finishRoundBlocked();
    }
    // todos passaram
    this.finishRoundBlocked();
  }

  finishRoundBatida(p, t, endsBefore) {
    let points = 1;
    let kind = 'simples';
    if (endsBefore) {
      const { left, right } = endsBefore;
      if (isDouble(t) && left === right && t.a === left) {
        points = 4; kind = 'cruzada';
      } else if (isDouble(t)) {
        points = 2; kind = 'carroça';
      } else if (left !== right && ((t.a === left && t.b === right) || (t.b === left && t.a === right))) {
        points = 3; kind = 'lá-e-lô';
      }
    }
    this.endRound({ reason: 'batida', kind, winner: p, team: this.teamOf(p), points });
  }

  finishRoundBlocked() {
    const teamPips = new Array(this.numTeams).fill(0);
    const playerPips = this.hands.map((h) => h.reduce((s, id) => s + pips(TILE_BY_ID.get(id)), 0));
    playerPips.forEach((v, p) => (teamPips[this.teamOf(p)] += v));
    const min = Math.min(...teamPips);
    const winners = teamPips.map((v, i) => (v === min ? i : -1)).filter((i) => i >= 0);
    if (winners.length > 1) {
      this.endRound({ reason: 'travado', kind: 'empate', winner: null, team: null, points: 0, teamPips, playerPips });
      return;
    }
    const team = winners[0];
    // jogador vencedor = quem da dupla tem menos pontos (para começar a próxima)
    let winner = null;
    for (let p = 0; p < this.n; p++) {
      if (this.teamOf(p) === team && (winner === null || playerPips[p] < playerPips[winner])) winner = p;
    }
    this.endRound({ reason: 'travado', kind: 'travado', winner, team, points: 1, teamPips, playerPips });
  }

  endRound(info) {
    if (info.team !== null) this.scores[info.team] += info.points;
    this.lastWinner = info.winner !== null ? info.winner : (this.lastStarter + 1) % this.n;
    this.roundOver = { ...info, hands: this.hands.map((h) => [...h]) };
    this.pushLog({ type: 'roundOver', ...info });
    const champ = this.scores.findIndex((s) => s >= this.targetScore);
    if (champ >= 0) this.gameOver = { team: champ, scores: [...this.scores] };
  }

  nextRound() {
    if (!this.roundOver || this.gameOver) return this.err('Ainda não é possível.');
    this.startRound();
    return { ok: true };
  }

  pushLog(e) {
    this.logSeq = (this.logSeq || 0) + 1;
    this.log.push({ seq: this.logSeq, ...e });
    if (this.log.length > 60) this.log.shift();
  }

  err(message) {
    return { ok: false, error: message };
  }

  /** Todas as pedras, para checagem de invariante. */
  allTileIds() {
    return [...this.hands.flat(), ...this.boneyard, ...this.discarded, ...this.chain.map((c) => c.id)];
  }

  /** Visão do estado para um jogador (não revela mãos alheias). */
  viewFor(p) {
    return {
      n: this.n,
      teamMode: this.teamMode,
      you: p,
      hand: p >= 0 ? [...this.hands[p]] : [],
      handCounts: this.hands.map((h) => h.length),
      chain: this.chain.map((c) => ({ ...c })),
      ends: this.ends,
      turn: this.turn,
      boneyard: this.boneyard.length,
      scores: [...this.scores],
      targetScore: this.targetScore,
      round: this.roundNumber,
      requiredTile: this.requiredTile,
      playable: p >= 0 ? this.playable(p) : [],
      canDraw: p === this.turn && !this.roundOver && this.boneyard.length > 0 && !this.canPlayAny(p),
      lastMove: this.lastMove,
      roundOver: this.roundOver,
      gameOver: this.gameOver,
      log: this.log.slice(-12),
    };
  }
}

module.exports = { DominoGame, ALL_TILES, TILE_BY_ID, makeRng, shuffle, pips, isDouble };
