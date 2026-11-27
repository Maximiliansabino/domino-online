'use strict';
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { DominoGame } = require('./src/game');
const { chooseMove } = require('./src/bot');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;
const BOT_DELAY_MS = 1100;
const OFFLINE_AUTOPLAY_MS = 30000; // jogador desconectado há 30s: o bot joga por ele
const NEXT_ROUND_MS = 9000;
const ROOM_IDLE_MS = 30 * 60 * 1000;
const BOT_NAMES = ['Zé Bot', 'Dona Bot', 'Seu Bot', 'Bot da Esquina'];

const app = express();
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.get('/healthz', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

const server = http.createServer(app);
const io = new Server(server, { pingInterval: 20000, pingTimeout: 25000 });

/** code -> room */
const rooms = new Map();

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  let code;
  do {
    code = Array.from(crypto.randomBytes(5), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  } while (rooms.has(code));
  return code;
}
const newToken = () => crypto.randomBytes(16).toString('hex');
const cleanName = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 16) || 'Jogador';

function createRoom() {
  const room = {
    code: newCode(),
    seats: [], // {pid, token, name, socketId, online, isBot, offlineSince}
    hostPid: null,
    game: null,
    timers: new Set(),
    chat: [],
    lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

function seatIndex(room, pid) {
  return room.seats.findIndex((s) => s.pid === pid);
}

function publicSeats(room) {
  return room.seats.map((s) => ({ pid: s.pid, name: s.name, online: s.online, isBot: s.isBot }));
}

function broadcast(room) {
  room.lastActive = Date.now();
  const base = {
    code: room.code,
    hostPid: room.hostPid,
    seats: publicSeats(room),
    status: room.game ? 'playing' : 'lobby',
    chat: room.chat.slice(-20),
  };
  room.seats.forEach((s, i) => {
    if (!s.socketId) return;
    io.to(s.socketId).emit('state', { ...base, me: s.pid, game: room.game ? room.game.viewFor(i) : null });
  });
}

function schedule(room, fn, ms) {
  const t = setTimeout(() => {
    room.timers.delete(t);
    fn();
  }, ms);
  room.timers.add(t);
}

function clearTimers(room) {
  for (const t of room.timers) clearTimeout(t);
  room.timers.clear();
}

/** Agenda a ação automática: bots, jogadores desconectados e próxima rodada. */
function tick(room) {
  clearTimers(room);
  const g = room.game;
  if (!g) return;
  if (g.gameOver) return;
  if (g.roundOver) {
    schedule(room, () => {
      if (room.game === g && g.roundOver && !g.gameOver) {
        g.nextRound();
        broadcast(room);
        tick(room);
      }
    }, NEXT_ROUND_MS);
    return;
  }
  if (!room.seats.some((s) => !s.isBot && s.online)) return; // ninguém olhando: pausa
  const seat = room.seats[g.turn];
  let delay = null;
  if (seat.isBot) delay = BOT_DELAY_MS;
  else if (!seat.online) delay = Math.max(800, OFFLINE_AUTOPLAY_MS - (Date.now() - (seat.offlineSince || Date.now())));
  if (delay === null) return;
  schedule(room, () => {
    if (room.game !== g || g.roundOver) return;
    const s = room.seats[g.turn];
    if (!s.isBot && s.online) return;
    const mv = chooseMove(g, g.turn);
    if (!mv) return;
    if (mv.type === 'draw') g.draw(g.turn);
    else g.play(g.turn, mv.id, mv.side);
    broadcast(room);
    tick(room);
  }, delay);
}

function addChat(room, from, text) {
  room.chat.push({ from, text: String(text).slice(0, 120), at: Date.now() });
  if (room.chat.length > 50) room.chat.shift();
}

io.on('connection', (socket) => {
  let room = null;
  let pid = null;

  const fail = (cb, error) => typeof cb === 'function' && cb({ ok: false, error });
  const mySeat = () => (room ? seatIndex(room, pid) : -1);

  function attach(r, seat) {
    room = r;
    pid = seat.pid;
    seat.socketId = socket.id;
    seat.online = true;
    seat.offlineSince = null;
    socket.join(r.code);
  }

  socket.on('create', ({ name } = {}, cb) => {
    if (room) return fail(cb, 'Você já está em uma sala.');
    const r = createRoom();
    const seat = { pid: newToken().slice(0, 8), token: newToken(), name: cleanName(name), isBot: false };
    r.seats.push(seat);
    r.hostPid = seat.pid;
    attach(r, seat);
    cb && cb({ ok: true, code: r.code, token: seat.token });
    broadcast(r);
  });

  socket.on('join', ({ code, name, token } = {}, cb) => {
    if (room) return fail(cb, 'Você já está em uma sala.');
    const r = rooms.get(String(code || '').toUpperCase().trim());
    if (!r) return fail(cb, 'Sala não encontrada. Confira o código.');
    // reconexão
    const existing = token && r.seats.find((s) => !s.isBot && s.token === token);
    if (existing) {
      if (existing.socketId && existing.socketId !== socket.id) io.sockets.sockets.get(existing.socketId)?.disconnect(true);
      attach(r, existing);
      cb && cb({ ok: true, code: r.code, token: existing.token, reconnected: true });
      broadcast(r);
      tick(r);
      return;
    }
    if (r.game) return fail(cb, 'A partida já começou nessa sala.');
    if (r.seats.length >= MAX_PLAYERS) return fail(cb, 'A sala está cheia (4 jogadores).');
    const seat = { pid: newToken().slice(0, 8), token: newToken(), name: cleanName(name), isBot: false };
    r.seats.push(seat);
    attach(r, seat);
    addChat(r, null, `${seat.name} entrou na sala.`);
    cb && cb({ ok: true, code: r.code, token: seat.token });
    broadcast(r);
  });

  const hostOnly = (cb) => {
    if (!room) return fail(cb, 'Você não está em uma sala.'), false;
    if (room.hostPid !== pid) return fail(cb, 'Só quem criou a sala pode fazer isso.'), false;
    return true;
  };

  socket.on('addBot', (_d, cb) => {
    if (!hostOnly(cb)) return;
    if (room.game) return fail(cb, 'A partida já começou.');
    if (room.seats.length >= MAX_PLAYERS) return fail(cb, 'A sala está cheia.');
    const used = new Set(room.seats.map((s) => s.name));
    const name = BOT_NAMES.find((n) => !used.has(n)) || 'Bot';
    room.seats.push({ pid: newToken().slice(0, 8), token: newToken(), name, isBot: true, online: true });
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('kick', ({ pid: target } = {}, cb) => {
    if (!hostOnly(cb)) return;
    if (room.game) return fail(cb, 'A partida já começou.');
    const i = seatIndex(room, target);
    if (i < 0 || target === pid) return fail(cb, 'Jogador inválido.');
    const [s] = room.seats.splice(i, 1);
    if (s.socketId) io.to(s.socketId).emit('kicked');
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('swap', ({ pid: target } = {}, cb) => {
    // host move um jogador uma posição para frente (para escolher as duplas)
    if (!hostOnly(cb)) return;
    if (room.game) return fail(cb, 'A partida já começou.');
    const i = seatIndex(room, target);
    if (i < 0) return fail(cb, 'Jogador inválido.');
    const j = (i + 1) % room.seats.length;
    [room.seats[i], room.seats[j]] = [room.seats[j], room.seats[i]];
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('start', ({ targetScore } = {}, cb) => {
    if (!hostOnly(cb)) return;
    if (room.game && !room.game.gameOver) return fail(cb, 'A partida já está em andamento.');
    if (room.seats.length < 2) return fail(cb, 'Precisa de pelo menos 2 jogadores (convide alguém ou adicione um bot).');
    const ts = [3, 6, 9, 12].includes(Number(targetScore)) ? Number(targetScore) : 6;
    room.game = new DominoGame(room.seats.length, { targetScore: ts });
    addChat(room, null, 'A partida começou! Boa sorte.');
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  socket.on('backToLobby', (_d, cb) => {
    if (!hostOnly(cb)) return;
    clearTimers(room);
    room.game = null;
    // remove jogadores que saíram de vez
    room.seats = room.seats.filter((s) => s.isBot || s.online);
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('play', ({ id, side } = {}, cb) => {
    const i = mySeat();
    if (i < 0 || !room.game) return fail(cb, 'Nenhuma partida em andamento.');
    const r = room.game.play(i, String(id), side === 'R' ? 'R' : 'L');
    if (!r.ok) return fail(cb, r.error);
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  socket.on('draw', (_d, cb) => {
    const i = mySeat();
    if (i < 0 || !room.game) return fail(cb, 'Nenhuma partida em andamento.');
    const r = room.game.draw(i);
    if (!r.ok) return fail(cb, r.error);
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  socket.on('nextRound', (_d, cb) => {
    if (!room || !room.game) return fail(cb, 'Nenhuma partida.');
    const r = room.game.nextRound();
    if (!r.ok) return fail(cb, r.error);
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  socket.on('chat', ({ text } = {}) => {
    const i = mySeat();
    if (i < 0) return;
    const t = String(text || '').trim();
    if (!t) return;
    addChat(room, room.seats[i].name, t);
    broadcast(room);
  });

  socket.on('leave', (_d, cb) => {
    if (!room) return cb && cb({ ok: true });
    const r = room;
    const i = mySeat();
    if (i >= 0) {
      const s = r.seats[i];
      if (r.game && !r.game.gameOver) {
        // durante a partida o assento vira bot
        s.isBot = true;
        s.socketId = null;
        s.name = `${s.name} (bot)`;
      } else {
        r.seats.splice(i, 1);
      }
      addChat(r, null, `${s.name.replace(' (bot)', '')} saiu da sala.`);
      if (r.hostPid === s.pid) {
        const next = r.seats.find((x) => !x.isBot);
        r.hostPid = next ? next.pid : null;
      }
    }
    socket.leave(r.code);
    room = null;
    pid = null;
    if (!r.seats.some((s) => !s.isBot)) {
      clearTimers(r);
      rooms.delete(r.code);
    } else {
      broadcast(r);
      tick(r);
    }
    cb && cb({ ok: true });
  });

  socket.on('disconnect', () => {
    if (!room) return;
    const i = mySeat();
    if (i < 0) return;
    const s = room.seats[i];
    if (s.socketId !== socket.id) return;
    s.online = false;
    s.socketId = null;
    s.offlineSince = Date.now();
    broadcast(room);
    tick(room);
  });
});

// limpeza de salas abandonadas
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    const anyone = r.seats.some((s) => !s.isBot && s.online);
    if (!anyone && now - r.lastActive > ROOM_IDLE_MS) {
      clearTimers(r);
      rooms.delete(code);
    }
  }
}, 60 * 1000).unref();

server.listen(PORT, () => console.log(`Dominó rodando em http://localhost:${PORT}`));
