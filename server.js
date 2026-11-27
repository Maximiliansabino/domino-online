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
const MAX_SPECTATORS = 20;
const BOT_DELAY_MS = 1100;
const OFFLINE_AUTOPLAY_MS = 30000; // jogador desconectado há 30s: o bot joga por ele
const NEXT_ROUND_MS = 9000;
const ROOM_IDLE_MS = 30 * 60 * 1000;
const BOT_NAMES = ['Zé Bot', 'Dona Bot', 'Seu Bot', 'Bot da Esquina'];
const SNAPSHOT_MAX_AGE_MS = 12 * 60 * 60 * 1000;

// ---------------- cópia de segurança das salas ----------------
// O Render reinicia o servidor a cada deploy e quando ele "dorme", e as salas
// vivem só na memória. Por isso cada cliente recebe uma cópia CRIPTOGRAFADA do
// estado da sala (AES-256-GCM). Se o servidor reiniciar, o primeiro jogador que
// reconectar devolve a cópia e a sala volta exatamente de onde parou. Ninguém
// consegue ler (nem alterar) as mãos dos outros a partir dessa cópia.
// ROOM_SECRET vem do Render (render.yaml gera um valor fixo); sem ela, uma chave
// aleatória é usada e a restauração só funciona enquanto o processo estiver vivo.
const SNAP_KEY = crypto.createHash('sha256')
  .update(process.env.ROOM_SECRET || crypto.randomBytes(32).toString('hex'))
  .digest();
if (!process.env.ROOM_SECRET) console.warn('ROOM_SECRET não definida: salas não sobrevivem a reinícios.');

function sealSnapshot(room) {
  const data = {
    v: 1,
    at: Date.now(),
    code: room.code,
    hostPid: room.hostPid,
    isPublic: !!room.isPublic,
    chat: room.chat.slice(-20),
    seats: room.seats.map(({ pid, token, name, isBot, replacedHuman }) => ({ pid, token, name, isBot, replacedHuman })),
    spectators: room.spectators.map(({ pid, token, name }) => ({ pid, token, name })),
    game: room.game ? room.game.toJSON() : null,
  };
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', SNAP_KEY, iv);
  const body = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

function openSnapshot(blob) {
  try {
    const buf = Buffer.from(String(blob), 'base64url');
    if (buf.length < 29 || buf.length > 200000) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', SNAP_KEY, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    const json = Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    const data = JSON.parse(json);
    if (data.v !== 1 || Date.now() - data.at > SNAPSHOT_MAX_AGE_MS) return null;
    return data;
  } catch {
    return null; // chave diferente, adulterada ou corrompida
  }
}

function restoreRoom(data) {
  const room = {
    code: data.code,
    seats: data.seats.map((s) => ({ ...s, online: !!s.isBot, socketId: null, offlineSince: s.isBot ? null : Date.now() })),
    spectators: data.spectators.map((s) => ({ ...s, online: false, socketId: null, offlineSince: Date.now() })),
    hostPid: data.hostPid,
    isPublic: !!data.isPublic,
    game: data.game ? DominoGame.fromJSON(data.game) : null,
    timers: new Set(),
    chat: data.chat || [],
    lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  addChat(room, null, 'O servidor reiniciou, mas a sala foi restaurada. ✔');
  return room;
}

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
const newPid = () => crypto.randomBytes(4).toString('hex');
const cleanName = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 16) || 'Jogador';

function createRoom() {
  const room = {
    code: newCode(),
    seats: [], // jogadores: {pid, token, name, socketId, online, isBot, offlineSince}
    spectators: [], // plateia: {pid, token, name, socketId, online}
    hostPid: null,
    game: null,
    timers: new Set(),
    chat: [],
    isPublic: false,
    lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

// ---------------- lista de salas públicas ----------------
// Quem está na tela inicial entra no canal "browse" e recebe a lista ao vivo.
function publicRooms() {
  const list = [];
  for (const r of rooms.values()) {
    if (!r.isPublic) continue;
    const online = humans(r).filter((s) => s.online);
    if (!online.length) continue; // sala sem ninguém conectado não aparece
    const host = [...r.seats, ...r.spectators].find((s) => s.pid === r.hostPid);
    const playing = !!(r.game && !r.game.gameOver);
    list.push({
      code: r.code,
      host: host ? host.name : 'Sala',
      players: r.seats.map((s) => (s.isBot ? `${s.name}` : s.name)),
      humans: r.seats.filter((s) => !s.isBot).length,
      bots: r.seats.filter((s) => s.isBot).length,
      seats: r.seats.length,
      spectators: r.spectators.length,
      status: playing ? 'playing' : 'lobby',
      canSit: !r.game && r.seats.length < MAX_PLAYERS,
      score: r.game ? r.game.scores : null,
      targetScore: r.game ? r.game.targetScore : null,
    });
  }
  // primeiro as salas com lugar vago, depois as em jogo
  return list.sort((a, b) => (b.canSit - a.canSit) || (a.seats - b.seats)).slice(0, 50);
}
let browseTimer = null;
function notifyBrowse() {
  if (browseTimer) return;
  browseTimer = setTimeout(() => {
    browseTimer = null;
    io.to('browse').emit('publicRooms', publicRooms());
  }, 400);
}

const seatIndex = (room, pid) => room.seats.findIndex((s) => s.pid === pid);
const specIndex = (room, pid) => room.spectators.findIndex((s) => s.pid === pid);
const humans = (room) => [...room.seats.filter((s) => !s.isBot), ...room.spectators];

function broadcast(room) {
  room.lastActive = Date.now();
  if (room.isPublic || room.wasPublic) notifyBrowse();
  room.wasPublic = room.isPublic;
  const base = {
    code: room.code,
    hostPid: room.hostPid,
    seats: room.seats.map((s) => ({ pid: s.pid, name: s.name, online: s.online, isBot: s.isBot, free: !!(s.isBot && s.replacedHuman) })),
    spectators: room.spectators.map((s) => ({ pid: s.pid, name: s.name, online: s.online })),
    status: room.game ? 'playing' : 'lobby',
    isPublic: !!room.isPublic,
    chat: room.chat.slice(-20),
    snap: sealSnapshot(room),
  };
  room.seats.forEach((s, i) => {
    if (!s.socketId) return;
    io.to(s.socketId).emit('state', { ...base, me: s.pid, role: 'player', game: room.game ? room.game.viewFor(i) : null });
  });
  if (!room.spectators.length) return;
  const specGame = room.game ? room.game.viewFor(-1) : null; // não revela nenhuma mão
  for (const s of room.spectators) {
    if (s.socketId) io.to(s.socketId).emit('state', { ...base, me: s.pid, role: 'spectator', game: specGame });
  }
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
  if (!humans(room).some((s) => s.online)) return; // ninguém olhando: pausa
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

function addChat(room, from, text, spectator = false) {
  room.chat.push({ from, text: String(text).slice(0, 120), at: Date.now(), spectator });
  if (room.chat.length > 50) room.chat.shift();
}

function pickNewHost(room) {
  const next = room.seats.find((x) => !x.isBot && x.online) || room.seats.find((x) => !x.isBot) || room.spectators[0];
  room.hostPid = next ? next.pid : null;
}

io.on('connection', (socket) => {
  let room = null;
  let pid = null;

  const fail = (cb, error) => typeof cb === 'function' && cb({ ok: false, error });
  const mySeat = () => (room ? seatIndex(room, pid) : -1);
  const mySpec = () => (room ? specIndex(room, pid) : -1);
  const me = () => (room ? room.seats[mySeat()] || room.spectators[mySpec()] : null);

  const hostOnly = (cb) => {
    if (!room) return fail(cb, 'Você não está em uma sala.'), false;
    if (room.hostPid !== pid) return fail(cb, 'Só o anfitrião pode fazer isso.'), false;
    return true;
  };

  function attach(r, person) {
    room = r;
    pid = person.pid;
    person.socketId = socket.id;
    person.online = true;
    person.offlineSince = null;
    socket.join(r.code);
  }

  socket.on('browse', () => {
    socket.join('browse');
    socket.emit('publicRooms', publicRooms());
  });
  socket.on('unbrowse', () => socket.leave('browse'));

  socket.on('setPublic', ({ isPublic } = {}, cb) => {
    if (!hostOnly(cb)) return;
    room.isPublic = !!isPublic;
    addChat(room, null, room.isPublic ? 'A sala agora é pública: aparece na lista de salas.' : 'A sala agora é privada: só entra quem tem o link.');
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('create', ({ name, isPublic } = {}, cb) => {
    if (room) return fail(cb, 'Você já está em uma sala.');
    const r = createRoom();
    r.isPublic = !!isPublic;
    const seat = { pid: newPid(), token: newToken(), name: cleanName(name), isBot: false };
    r.seats.push(seat);
    r.hostPid = seat.pid;
    attach(r, seat);
    cb && cb({ ok: true, code: r.code, token: seat.token });
    broadcast(r);
  });

  socket.on('join', ({ code, name, token, watch, snap } = {}, cb) => {
    if (room) return fail(cb, 'Você já está em uma sala.');
    const wanted = String(code || '').toUpperCase().trim();
    let r = rooms.get(wanted);
    if (!r && token && snap) {
      // servidor reiniciou: restaura a sala a partir da cópia criptografada
      const data = openSnapshot(snap);
      const known = data && data.code === wanted &&
        [...data.seats.filter((s) => !s.isBot), ...data.spectators].some((s) => s.token === token);
      if (known) r = restoreRoom(data);
    }
    if (!r) return fail(cb, 'Sala não encontrada. Confira o código.');
    // reconexão (jogador ou espectador)
    const existing = token && [...r.seats.filter((s) => !s.isBot), ...r.spectators].find((s) => s.token === token);
    if (existing) {
      if (existing.socketId && existing.socketId !== socket.id) io.sockets.sockets.get(existing.socketId)?.disconnect(true);
      attach(r, existing);
      cb && cb({ ok: true, code: r.code, token: existing.token, reconnected: true });
      broadcast(r);
      tick(r);
      return;
    }
    const person = { pid: newPid(), token: newToken(), name: cleanName(name) };
    // partida em andamento, mesa cheia ou pediu para assistir: vai para a plateia
    if (watch || r.game || r.seats.length >= MAX_PLAYERS) {
      if (r.spectators.length >= MAX_SPECTATORS) return fail(cb, 'A plateia desta sala está lotada.');
      r.spectators.push(person);
      attach(r, person);
      addChat(r, null, `${person.name} está assistindo 👀`);
      const why = r.game ? 'A partida já começou: você está assistindo.' : watch ? 'Você está na plateia.' : 'A mesa está cheia: você está na plateia.';
      cb && cb({ ok: true, code: r.code, token: person.token, spectator: true, message: why });
      broadcast(r);
      return;
    }
    person.isBot = false;
    r.seats.push(person);
    attach(r, person);
    addChat(r, null, `${person.name} entrou na sala.`);
    cb && cb({ ok: true, code: r.code, token: person.token });
    broadcast(r);
  });


  // espectador senta à mesa (só no lobby, com lugar vago)
  socket.on('sit', (_d, cb) => {
    const i = mySpec();
    if (i < 0) return fail(cb, 'Você já está na mesa.');
    if (room.game) return fail(cb, 'Espere a partida acabar para sentar.');
    if (room.seats.length >= MAX_PLAYERS) return fail(cb, 'A mesa está cheia.');
    const [s] = room.spectators.splice(i, 1);
    s.isBot = false;
    room.seats.push(s);
    addChat(room, null, `${s.name} sentou para jogar.`);
    cb && cb({ ok: true });
    broadcast(room);
  });

  // espectador assume, no meio da partida, o lugar de alguém que saiu (e virou bot)
  socket.on('takeSeat', ({ pid: target } = {}, cb) => {
    const si = mySpec();
    if (si < 0) return fail(cb, 'Você já está na mesa.');
    if (!room.game || room.game.gameOver) return fail(cb, 'Não há partida em andamento.');
    const i = seatIndex(room, target);
    if (i < 0 || !room.seats[i].isBot || !room.seats[i].replacedHuman) return fail(cb, 'Esse lugar não está livre.');
    const [s] = room.spectators.splice(si, 1);
    s.isBot = false;
    room.seats[i] = s; // herda a mão e a pontuação daquele lugar
    addChat(room, null, `${s.name} assumiu o lugar vago na mesa.`);
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  // jogador levanta e vai para a plateia (só no lobby)
  socket.on('watch', (_d, cb) => {
    const i = mySeat();
    if (i < 0) return fail(cb, 'Você já está na plateia.');
    if (room.game) return fail(cb, 'Não dá para levantar no meio da partida.');
    if (room.spectators.length >= MAX_SPECTATORS) return fail(cb, 'A plateia está lotada.');
    const [s] = room.seats.splice(i, 1);
    room.spectators.push(s);
    addChat(room, null, `${s.name} foi para a plateia.`);
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('addBot', (_d, cb) => {
    if (!hostOnly(cb)) return;
    if (room.game) return fail(cb, 'A partida já começou.');
    if (room.seats.length >= MAX_PLAYERS) return fail(cb, 'A mesa está cheia.');
    const used = new Set(room.seats.map((s) => s.name));
    const name = BOT_NAMES.find((n) => !used.has(n)) || 'Bot';
    room.seats.push({ pid: newPid(), token: newToken(), name, isBot: true, online: true });
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('kick', ({ pid: target } = {}, cb) => {
    if (!hostOnly(cb)) return;
    if (target === pid) return fail(cb, 'Jogador inválido.');
    const si = specIndex(room, target);
    if (si >= 0) {
      const [s] = room.spectators.splice(si, 1);
      if (s.socketId) io.to(s.socketId).emit('kicked');
      cb && cb({ ok: true });
      return broadcast(room);
    }
    if (room.game) return fail(cb, 'A partida já começou.');
    const i = seatIndex(room, target);
    if (i < 0) return fail(cb, 'Jogador inválido.');
    const [s] = room.seats.splice(i, 1);
    if (s.socketId) io.to(s.socketId).emit('kicked');
    cb && cb({ ok: true });
    broadcast(room);
  });

  // anfitrião manda um jogador da mesa para a plateia (ou um espectador para a mesa)
  socket.on('move', ({ pid: target } = {}, cb) => {
    if (!hostOnly(cb)) return;
    if (room.game) return fail(cb, 'A partida já começou.');
    const si = specIndex(room, target);
    if (si >= 0) {
      if (room.seats.length >= MAX_PLAYERS) return fail(cb, 'A mesa está cheia.');
      const [s] = room.spectators.splice(si, 1);
      s.isBot = false;
      room.seats.push(s);
    } else {
      const i = seatIndex(room, target);
      if (i < 0) return fail(cb, 'Jogador inválido.');
      const [s] = room.seats.splice(i, 1);
      if (s.isBot) return cb && cb({ ok: true }), broadcast(room); // bot não assiste: só sai
      room.spectators.push(s);
    }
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
    if (room.seats.length < 2) return fail(cb, 'Precisa de pelo menos 2 jogadores na mesa (convide alguém ou adicione um bot).');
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
    // quem saiu durante a partida (virou bot) libera o lugar; offline sai da lista
    room.seats = room.seats.filter((s) => (s.isBot ? !s.replacedHuman : s.online));
    room.spectators = room.spectators.filter((s) => s.online);
    cb && cb({ ok: true });
    broadcast(room);
  });

  socket.on('play', ({ id, side } = {}, cb) => {
    const i = mySeat();
    if (i < 0 || !room.game) return fail(cb, mySpec() >= 0 ? 'Você está assistindo.' : 'Nenhuma partida em andamento.');
    const r = room.game.play(i, String(id), side === 'R' ? 'R' : 'L');
    if (!r.ok) return fail(cb, r.error);
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  socket.on('draw', (_d, cb) => {
    const i = mySeat();
    if (i < 0 || !room.game) return fail(cb, mySpec() >= 0 ? 'Você está assistindo.' : 'Nenhuma partida em andamento.');
    const r = room.game.draw(i);
    if (!r.ok) return fail(cb, r.error);
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  socket.on('nextRound', (_d, cb) => {
    if (mySeat() < 0 || !room.game) return fail(cb, 'Só quem está jogando pode adiantar a rodada.');
    const r = room.game.nextRound();
    if (!r.ok) return fail(cb, r.error);
    cb && cb({ ok: true });
    broadcast(room);
    tick(room);
  });

  socket.on('chat', ({ text } = {}) => {
    const p = me();
    if (!p) return;
    const t = String(text || '').trim();
    if (!t) return;
    addChat(room, p.name, t, mySpec() >= 0);
    broadcast(room);
  });

  socket.on('leave', (_d, cb) => {
    if (!room) return cb && cb({ ok: true });
    const r = room;
    const si = mySpec();
    const i = mySeat();
    if (si >= 0) {
      const [s] = r.spectators.splice(si, 1);
      addChat(r, null, `${s.name} saiu da plateia.`);
    } else if (i >= 0) {
      const s = r.seats[i];
      if (r.game && !r.game.gameOver) {
        // durante a partida o assento vira bot
        addChat(r, null, `${s.name} saiu; um bot assumiu o lugar.`);
        s.isBot = true;
        s.replacedHuman = true;
        s.socketId = null;
        s.online = true;
        s.name = `${s.name} (bot)`;
      } else {
        r.seats.splice(i, 1);
        addChat(r, null, `${s.name} saiu da sala.`);
      }
    }
    if (r.hostPid === pid) pickNewHost(r);
    socket.leave(r.code);
    room = null;
    pid = null;
    if (!humans(r).length) {
      clearTimers(r);
      rooms.delete(r.code);
      notifyBrowse();
    } else {
      broadcast(r);
      tick(r);
    }
    cb && cb({ ok: true });
  });

  socket.on('disconnect', () => {
    if (!room) return;
    const p = me();
    if (!p || p.socketId !== socket.id) return;
    p.online = false;
    p.socketId = null;
    p.offlineSince = Date.now();
    broadcast(room);
    tick(room);
  });
});

// limpeza de salas abandonadas
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    if (!humans(r).some((s) => s.online) && now - r.lastActive > ROOM_IDLE_MS) {
      clearTimers(r);
      rooms.delete(code);
      notifyBrowse();
    }
  }
}, 60 * 1000).unref();

server.listen(PORT, () => console.log(`Dominó rodando em http://localhost:${PORT}`));
