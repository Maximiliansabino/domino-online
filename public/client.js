/* global io */
'use strict';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const socket = io({ transports: ['websocket', 'polling'] });

// ---------------- sessão (por navegador) ----------------
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sem storage */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* sem storage */ } },
};
// a sessão fica por aba (sessionStorage): recarregar a página reconecta no mesmo lugar,
// e duas abas no mesmo navegador viram jogadores diferentes.
const tabStore = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* sem storage */ } },
  del(k) { try { sessionStorage.removeItem(k); } catch { /* sem storage */ } },
};
let session = tabStore.get('domino.session'); // {code, token}
// Cópia de segurança (criptografada pelo servidor) para restaurar a sala se o
// servidor reiniciar. Também fica no localStorage: no celular o navegador às vezes
// descarta a aba em segundo plano e perde o sessionStorage.
{
  const last = store.get('domino.last');
  const urlCode = (new URLSearchParams(location.search).get('sala') || '').toUpperCase();
  if (!session && last && last.code === urlCode && Date.now() - (last.at || 0) < 12 * 3600 * 1000) {
    session = { code: last.code, token: last.token };
    tabStore.set('domino.session', session);
  }
}
let snap = tabStore.get('domino.snap') || (store.get('domino.last') || {}).snap || null;
function forgetSession() {
  session = null; snap = null;
  tabStore.del('domino.session'); tabStore.del('domino.snap'); store.del('domino.last');
}
let state = null;
let selected = null; // id da pedra selecionada quando encaixa nas duas pontas
let lastSeq = 0;
let prevHand = new Set();
let chatSeen = 0;
let drawerOpen = false;
let muted = !!store.get('domino.muted');
let roundTimer = null;

const params = new URLSearchParams(location.search);
const inviteCode = (params.get('sala') || '').toUpperCase().slice(0, 5);

// ---------------- som ----------------
let actx = null;
function audio() {
  if (!actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } }
  if (actx.state === 'suspended') actx.resume();
  return actx;
}
function clack() {
  if (muted) return;
  const ctx = audio(); if (!ctx) return;
  const len = 0.07;
  const buf = ctx.createBuffer(1, ctx.sampleRate * len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 4);
  const src = ctx.createBufferSource(); src.buffer = buf;
  const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 1800 + Math.random() * 600; f.Q.value = 1.2;
  const g = ctx.createGain(); g.gain.value = 0.9;
  src.connect(f).connect(g).connect(ctx.destination); src.start();
}
function chime(freqs = [660, 880], dur = 0.12) {
  if (muted) return;
  const ctx = audio(); if (!ctx) return;
  freqs.forEach((fr, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = fr;
    const t = ctx.currentTime + i * dur;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + dur * 1.6);
    o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + dur * 2);
  });
}
document.addEventListener('pointerdown', () => audio(), { once: true });

// ---------------- pedras ----------------
const PIPS_V = { 0: [], 1: [4], 2: [2, 6], 3: [2, 4, 6], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8] };
const PIPS_H = { ...PIPS_V, 2: [0, 8], 3: [0, 4, 8], 6: [0, 1, 2, 6, 7, 8] };
function half(n, horizontal) {
  const h = document.createElement('div');
  h.className = 'half';
  h.dataset.n = n;
  const on = new Set((horizontal ? PIPS_H : PIPS_V)[n]);
  for (let i = 0; i < 9; i++) {
    const c = document.createElement('span');
    if (on.has(i)) c.className = 'pip';
    h.appendChild(c);
  }
  return h;
}
function makeTile(a, b, orient = 'v', opts = {}) {
  const el = document.createElement(opts.button ? 'button' : 'div');
  el.className = `tile ${orient}${opts.flip ? ' flip' : ''}${opts.back ? ' back' : ''}`;
  if (!opts.back) {
    el.appendChild(half(a, orient === 'h'));
    el.appendChild(half(b, orient === 'h'));
    el.setAttribute('aria-label', `pedra ${a} e ${b}`);
  }
  return el;
}
const parseId = (id) => id.split('-').map(Number);
const openName = (id) => { const [a, b] = parseId(id); return `${a === b ? 'a carroça' : 'a pedra'} ${a}|${b}`; };
$$('.logo-tile').forEach((el) => {
  const t = makeTile(+el.dataset.a, +el.dataset.b);
  el.append(...t.childNodes);
});

// ---------------- aparência (por aparelho) ----------------
const TABLES = [
  { id: 'verde', name: 'Verde', colors: ['#1d7556', '#145c43', '#0f3b2c'] },
  { id: 'azul', name: 'Azul', colors: ['#2b67a8', '#1c4f86', '#10305a'] },
  { id: 'vinho', name: 'Vinho', colors: ['#9a2c45', '#7a1f33', '#4a1120'] },
];
const TILE_STYLES = [
  { id: 'marfim', name: 'Marfim' },
  { id: 'preta', name: 'Preta' },
  { id: 'colorida', name: 'Pontos coloridos' },
];
function applyTheme() {
  const t = store.get('domino.table') || 'verde';
  const p = store.get('domino.tiles') || 'marfim';
  document.documentElement.dataset.table = t;
  document.documentElement.dataset.tiles = p;
  const tc = (TABLES.find((x) => x.id === t) || TABLES[0]).colors[2];
  document.querySelector('meta[name="theme-color"]').setAttribute('content', tc);
  return { t, p };
}
function renderThemePicker() {
  const { t, p } = applyTheme();
  const ts = $('#table-swatches');
  ts.innerHTML = '';
  for (const opt of TABLES) {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.setAttribute('aria-pressed', String(opt.id === t));
    const f = document.createElement('span'); f.className = 'felt';
    f.style.background = `radial-gradient(ellipse at 50% 40%, ${opt.colors[0]}, ${opt.colors[1]} 50%, ${opt.colors[2]})`;
    b.append(f, document.createTextNode(opt.name));
    b.onclick = () => { store.set('domino.table', opt.id); renderThemePicker(); };
    ts.appendChild(b);
  }
  const ps = $('#tile-swatches');
  ps.innerHTML = '';
  for (const opt of TILE_STYLES) {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.setAttribute('aria-pressed', String(opt.id === p));
    const demo = document.createElement('span'); demo.className = 'tile-demo';
    demo.dataset.preview = opt.id;
    demo.append(makeTile(1, 2, 'v'), makeTile(3, 5, 'v'), makeTile(4, 6, 'v'));
    b.append(demo, document.createTextNode(opt.name));
    b.onclick = () => { store.set('domino.tiles', opt.id); renderThemePicker(); };
    ps.appendChild(b);
  }
}
applyTheme();

// ---------------- telas ----------------
function show(id) {
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  const browsing = id === 'screen-home';
  if (browsing !== show.browsing) {
    show.browsing = browsing;
    socket.emit(browsing ? 'browse' : 'unbrowse');
  }
}
function toast(msg, ms = 1800) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
const inviteUrl = (code) => `${location.origin}/?sala=${code}`;
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Link copiado!'); return true; } catch {
    const i = $('#invite-link'); i.select(); document.execCommand && document.execCommand('copy'); toast('Link copiado!'); return true;
  }
}

// ---------------- HOME ----------------
const nameInput = $('#name');
nameInput.value = store.get('domino.name') || '';
function myName() {
  const n = nameInput.value.trim();
  if (!n) { $('#home-error').textContent = 'Digite seu nome primeiro.'; nameInput.focus(); return null; }
  store.set('domino.name', n);
  return n;
}
function setInviteMode(on) {
  $('#invite-banner').classList.toggle('hidden', !on);
  $('#home-invited').classList.toggle('hidden', !on);
  $('#home-create').classList.toggle('hidden', on);
  if (on) $('#invite-code').textContent = inviteCode;
}
function joined(res) {
  session = { code: res.code, token: res.token };
  tabStore.set('domino.session', session);
  history.replaceState(null, '', `/?sala=${res.code}`);
}
$('#btn-create').onclick = () => {
  const name = myName(); if (!name) return;
  socket.emit('create', { name, isPublic: $('#create-public').checked }, (res) => {
    if (!res.ok) return ($('#home-error').textContent = res.error);
    joined(res);
  });
};
function join(code, watch = false) {
  const name = myName(); if (!name) return;
  if (!code || code.length < 5) { $('#home-error').textContent = 'O código da sala tem 5 letras.'; return; }
  socket.emit('join', { code, name, watch }, (res) => {
    if (!res.ok) return ($('#home-error').textContent = res.error);
    joined(res);
    if (res.message) toast(res.message, 3000);
  });
}
$('#btn-join').onclick = () => join($('#code').value.trim().toUpperCase());
$('#code').addEventListener('keydown', (e) => e.key === 'Enter' && $('#btn-join').click());
nameInput.addEventListener('keydown', (e) => e.key === 'Enter' && (inviteCode ? $('#btn-join-invite') : $('#btn-create')).click());
$('#btn-join-invite').onclick = () => join(inviteCode);
$('#btn-watch-invite').onclick = () => join(inviteCode, true);
$('#btn-cancel-invite').onclick = () => { history.replaceState(null, '', '/'); setInviteMode(false); };
setInviteMode(!!inviteCode && !(session && session.code === inviteCode));

function leaveRoom() {
  socket.emit('leave', {}, () => {});
  session = null; state = null;
  forgetSession();
  history.replaceState(null, '', '/');
  setInviteMode(false);
  closeModals();
  show('screen-home');
}

// ---------------- conexão ----------------
socket.on('connect', () => {
  $('#conn').classList.add('hidden');
  if (session) {
    const restoring = !!snap;
    socket.emit('join', { code: session.code, token: session.token, name: store.get('domino.name'), snap }, (res) => {
      if (!res.ok) {
        forgetSession();
        $('#home-error').textContent = res.error === 'Sala não encontrada. Confira o código.'
          ? 'A sala anterior não existe mais (o servidor pode ter reiniciado).'
          : res.error;
        setInviteMode(!!inviteCode && res.error !== 'Sala não encontrada. Confira o código.');
        show('screen-home');
      }
    });
  }
});
socket.on('disconnect', () => { if (session) $('#conn').classList.remove('hidden'); });
socket.on('kicked', () => {
  forgetSession(); state = null;
  history.replaceState(null, '', '/');
  setInviteMode(false);
  show('screen-home');
  $('#home-error').textContent = 'Você foi removido da sala.';
});

socket.on('state', (s) => {
  const wasPlaying = state && state.status === 'playing';
  state = s;
  if (s.snap && session && s.code === session.code) {
    snap = s.snap;
    tabStore.set('domino.snap', snap);
    store.set('domino.last', { code: session.code, token: session.token, snap, at: Date.now() });
  }
  if (s.status === 'lobby') {
    if (wasPlaying) closeModals();
    lastSeq = 0; prevHand = new Set();
    renderLobby();
    show('screen-lobby');
  } else {
    show('screen-game');
    renderGame();
  }
  renderChat();
});

// ---------------- LOBBY ----------------
const TEAM_COLORS = ['var(--team0)', 'var(--team1)', 'var(--team2)', 'var(--team3)'];
function seatColor(i, n) {
  return TEAM_COLORS[n === 4 ? i % 2 : i];
}
const initials = (name) => name.replace(/\(bot\)/, '').trim().slice(0, 1).toUpperCase() || '?';
const isHost = () => state && state.hostPid === state.me;
const isSpectator = () => state && state.role === 'spectator';

function renderAudience() {
  const s = state;
  const box = $('#audience');
  box.classList.toggle('hidden', !s.spectators.length);
  $('#audience-count').textContent = `(${s.spectators.length})`;
  const ul = $('#audience-list');
  ul.innerHTML = '';
  for (const sp of s.spectators) {
    const li = document.createElement('li');
    li.className = 'seat';
    li.innerHTML = '<span class="avatar">👀</span><span class="name"></span>';
    li.querySelector('.name').textContent = sp.name;
    if (sp.pid === s.me) li.insertAdjacentHTML('beforeend', '<span class="tag you">você</span>');
    if (sp.pid === s.hostPid) li.insertAdjacentHTML('beforeend', '<span class="tag">anfitrião</span>');
    li.insertAdjacentHTML('beforeend', `<span class="dot ${sp.online ? '' : 'off'}"></span>`);
    if (isHost() && s.seats.length < 4) {
      const up = document.createElement('button');
      up.className = 'btn ghost small'; up.textContent = '↑ mesa'; up.title = 'Colocar na mesa';
      up.setAttribute('aria-label', `Colocar ${sp.name} na mesa`);
      up.onclick = () => socket.emit('move', { pid: sp.pid }, (r) => !r.ok && toast(r.error));
      li.appendChild(up);
    }
    if (isHost() && sp.pid !== s.me) {
      const k = document.createElement('button');
      k.className = 'btn ghost small'; k.textContent = '✕';
      k.setAttribute('aria-label', `Remover ${sp.name}`);
      k.onclick = () => socket.emit('kick', { pid: sp.pid });
      li.appendChild(k);
    }
    ul.appendChild(li);
  }
}

function renderLobby() {
  const s = state;
  $('#lobby-code').textContent = s.code;
  const url = inviteUrl(s.code);
  $('#invite-link').value = url;
  const msg = `Bora jogar dominó? Entra na minha sala: ${url}`;
  $('#btn-whatsapp').href = `https://wa.me/?text=${encodeURIComponent(msg)}`;
  $('#btn-share').classList.toggle('hidden', !navigator.share);
  $('#lobby-count').textContent = `(${s.seats.length}/4)`;
  const n = s.seats.length;
  $('#lobby-teams-hint').textContent = n === 4
    ? 'Com 4 jogadores: duplas! 1º e 3º contra 2º e 4º (use ⇅ para trocar de lugar).'
    : n < 2 ? 'Precisa de pelo menos 2 jogadores.' : `${n} jogadores: cada um por si, com compra no dorme.`;

  const ul = $('#lobby-seats');
  ul.innerHTML = '';
  s.seats.forEach((seat, i) => {
    const li = document.createElement('li');
    li.className = 'seat';
    li.style.setProperty('--team-color', seatColor(i, n));
    li.innerHTML = `<span class="avatar"></span><span class="name"></span>`;
    li.querySelector('.avatar').textContent = seat.isBot ? '🤖' : initials(seat.name);
    li.querySelector('.name').textContent = seat.name;
    if (seat.pid === s.me) li.insertAdjacentHTML('beforeend', '<span class="tag you">você</span>');
    if (seat.pid === s.hostPid) li.insertAdjacentHTML('beforeend', '<span class="tag">anfitrião</span>');
    if (!seat.isBot) li.insertAdjacentHTML('beforeend', `<span class="dot ${seat.online ? '' : 'off'}" title="${seat.online ? 'online' : 'offline'}"></span>`);
    if (isHost() && n > 1) {
      const sw = document.createElement('button');
      sw.className = 'btn ghost small'; sw.textContent = '⇅'; sw.title = 'Mover para baixo';
      sw.setAttribute('aria-label', `Trocar ${seat.name} de lugar`);
      sw.onclick = () => socket.emit('swap', { pid: seat.pid });
      li.appendChild(sw);
    }
    if (isHost() && seat.pid !== s.me && !seat.isBot) {
      const dn = document.createElement('button');
      dn.className = 'btn ghost small'; dn.textContent = '👀'; dn.title = 'Mandar para a plateia';
      dn.setAttribute('aria-label', `Mandar ${seat.name} para a plateia`);
      dn.onclick = () => socket.emit('move', { pid: seat.pid }, (r) => !r.ok && toast(r.error));
      li.appendChild(dn);
    }
    if (isHost() && seat.pid !== s.me) {
      const k = document.createElement('button');
      k.className = 'btn ghost small'; k.textContent = '✕'; k.title = 'Remover';
      k.setAttribute('aria-label', `Remover ${seat.name}`);
      k.onclick = () => socket.emit('kick', { pid: seat.pid });
      li.appendChild(k);
    }
    ul.appendChild(li);
  });
  for (let i = n; i < 4; i++) {
    const li = document.createElement('li');
    li.className = 'seat empty';
    li.textContent = 'Lugar vago — mande o link!';
    ul.appendChild(li);
  }
  $('#host-controls').classList.toggle('hidden', !isHost());
  $('#guest-wait').classList.toggle('hidden', isHost());
  $('#btn-add-bot').disabled = n >= 4;
  $('#btn-start').disabled = n < 2;
  $('#public-toggle-row').classList.toggle('hidden', !isHost());
  $('#lobby-public').checked = !!s.isPublic;
  $('#public-status').textContent = isHost() ? '' : s.isPublic ? '🌐 Sala pública: aparece na lista de salas.' : '🔒 Sala privada: só entra quem tem o link.';
  $('#public-status').classList.toggle('hidden', isHost());
  const spec = isSpectator();
  $('#spectator-box').classList.toggle('hidden', !spec);
  $('#btn-sit').disabled = n >= 4;
  $('#btn-sit').textContent = n >= 4 ? 'Mesa cheia — espere um lugar vagar' : 'Sentar para jogar';
  $('#btn-watch').classList.toggle('hidden', spec);
  renderAudience();
}
$('#lobby-public').onchange = (e) => socket.emit('setPublic', { isPublic: e.target.checked }, (r) => {
  if (!r.ok) { toast(r.error); e.target.checked = !e.target.checked; }
});
$('#btn-sit').onclick = () => socket.emit('sit', {}, (r) => !r.ok && ($('#lobby-error').textContent = r.error));
$('#btn-watch').onclick = () => socket.emit('watch', {}, (r) => !r.ok && ($('#lobby-error').textContent = r.error));
$('#btn-copy').onclick = () => copy($('#invite-link').value);
$('#btn-share').onclick = () => navigator.share({ title: 'Dominó com os Amigos', text: 'Bora jogar dominó?', url: inviteUrl(state.code) }).catch(() => {});
$('#btn-add-bot').onclick = () => socket.emit('addBot', {}, (r) => !r.ok && ($('#lobby-error').textContent = r.error));
$('#btn-start').onclick = () => socket.emit('start', { targetScore: $('#target-score').value }, (r) => {
  $('#lobby-error').textContent = r.ok ? '' : r.error;
});
$('#btn-leave-lobby').onclick = leaveRoom;

// ---------------- CHAT ----------------
function renderChat() {
  if (!state) return;
  for (const ul of [$('#lobby-chat-log'), $('#game-chat-log')]) {
    const atBottom = ul.scrollTop + ul.clientHeight >= ul.scrollHeight - 20;
    ul.innerHTML = '';
    for (const m of state.chat) {
      const li = document.createElement('li');
      if (!m.from) { li.className = 'sys'; li.textContent = m.text; } else {
        const b = document.createElement('b'); b.textContent = `${m.spectator ? '👀 ' : ''}${m.from}: `;
        if (m.spectator) b.className = 'spec';
        li.append(b, document.createTextNode(m.text));
      }
      ul.appendChild(li);
    }
    if (atBottom || true) ul.scrollTop = ul.scrollHeight;
  }
  const last = state.chat.length ? state.chat[state.chat.length - 1].at : 0;
  const unread = state.chat.filter((m) => m.at > chatSeen && m.from).length;
  if (drawerOpen) chatSeen = last;
  const badge = $('#chat-badge');
  if (!drawerOpen && unread > 0 && state.status === 'playing') {
    badge.textContent = unread; badge.classList.remove('hidden');
    const newest = state.chat[state.chat.length - 1];
    if (newest.from && newest.at > (renderChat._lastToast || 0)) {
      renderChat._lastToast = newest.at;
      if (chatSeen) toast(`${newest.from}: ${newest.text}`, 2500);
    }
  } else badge.classList.add('hidden');
  if (!chatSeen) chatSeen = last || 1;
}
$$('[data-chat]').forEach((f) => f.addEventListener('submit', (e) => {
  e.preventDefault();
  const i = f.querySelector('input');
  if (i.value.trim()) socket.emit('chat', { text: i.value });
  i.value = '';
}));
$$('[data-quick]').forEach((b) => (b.onclick = () => socket.emit('chat', { text: b.dataset.quick })));
$('#btn-chat').onclick = () => {
  drawerOpen = !drawerOpen;
  $('#chat-drawer').classList.toggle('hidden', !drawerOpen);
  renderChat();
};
$('[data-close-drawer]').onclick = () => { drawerOpen = false; $('#chat-drawer').classList.add('hidden'); };

// ---------------- JOGO ----------------
const nameOf = (i) => (state.seats[i] ? state.seats[i].name : `Jogador ${i + 1}`);
const POSITIONS = { 2: { 1: 'top' }, 3: { 1: 'right', 2: 'left' }, 4: { 1: 'right', 2: 'top', 3: 'left' } };

function teamLabel(team) {
  const g = state.game;
  if (g.you < 0) {
    // espectador: mostra os nomes
    if (!g.teamMode) return nameOf(team);
    return [team, team + 2].map((i) => nameOf(i).replace(' (bot)', '').split(' ')[0]).join(' & ');
  }
  if (g.teamMode) return team === g.you % 2 ? 'Nós' : 'Eles';
  return team === g.you ? 'Você' : nameOf(team);
}

function renderScores() {
  const g = state.game;
  const sb = $('#scoreboard');
  sb.innerHTML = '';
  const base = viewSeat();
  const teams = g.teamMode ? [base % 2, 1 - (base % 2)] : g.scores.map((_, i) => i);
  for (const t of teams) {
    const chip = document.createElement('div');
    chip.className = 'score-chip';
    chip.style.setProperty('--team-color', TEAM_COLORS[t]);
    const nm = document.createElement('span'); nm.className = 'tn'; nm.textContent = teamLabel(t);
    chip.dataset.short = g.teamMode ? teamLabel(t) : teamLabel(t).slice(0, 1).toUpperCase();
    chip.title = teamLabel(t);
    const pts = document.createElement('span'); pts.className = 'pts'; pts.textContent = g.scores[t];
    chip.append(nm, pts);
    sb.appendChild(chip);
  }
  const goal = document.createElement('span'); goal.className = 'score-chip goal-chip'; goal.style.setProperty('--team-color', 'transparent');
  goal.innerHTML = `<span class="goal">até ${g.targetScore}</span>`;
  sb.appendChild(goal);
  const by = $('#boneyard');
  by.classList.toggle('hidden', g.teamMode);
  by.innerHTML = `<span class="bl">Dorme: </span>${g.boneyard}`;
  by.title = `Pedras no dorme · partida até ${g.targetScore} pontos`;
  const vw = $('#viewers');
  vw.classList.toggle('hidden', !state.spectators.length);
  vw.textContent = `👀 ${state.spectators.length}`;
}

// assento mostrado embaixo: o seu, ou o 1º jogador para quem está assistindo
const viewSeat = () => (state.game.you >= 0 ? state.game.you : 0);

function renderOpponents() {
  const g = state.game;
  ['top', 'left', 'right'].forEach((p) => ($(`#opp-${p}`).innerHTML = ''));
  const base = viewSeat();
  for (let i = 0; i < g.n; i++) {
    if (i === base) continue;
    const rel = (i - base + g.n) % g.n;
    const pos = POSITIONS[g.n][rel];
    const box = $(`#opp-${pos}`);
    const seat = state.seats[i] || {};
    box.className = `opponent pos-${pos}${g.turn === i && !g.roundOver ? ' turn' : ''}${!seat.isBot && seat.online === false ? ' offline' : ''}`;
    box.style.setProperty('--team-color', seatColor(i, g.n));
    const who = document.createElement('div'); who.className = 'who';
    const av = document.createElement('span'); av.className = 'avatar'; av.textContent = seat.isBot ? '🤖' : initials(nameOf(i));
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = nameOf(i);
    who.append(av, nm);
    box.appendChild(who);
    if (g.teamMode && g.you >= 0 && i % 2 === g.you % 2) box.insertAdjacentHTML('beforeend', '<span class="partner-tag">parceiro</span>');
    const backs = document.createElement('div'); backs.className = 'backs';
    for (let k = 0; k < g.handCounts[i]; k++) backs.appendChild(makeTile(0, 0, 'v', { back: true }));
    box.appendChild(backs);
    const c = document.createElement('div'); c.className = 'count';
    c.textContent = `${g.handCounts[i]} ${g.handCounts[i] === 1 ? 'pedra' : 'pedras'}${!seat.isBot && seat.online === false ? ' · offline' : ''}`;
    box.appendChild(c);
    const th = document.createElement('div'); th.className = 'thinking';
    th.textContent = g.turn === i && !g.roundOver ? 'jogando…' : '';
    box.appendChild(th);
  }
}

function boardItems(g, newId) {
  const items = g.chain.map((c) => ({ ...c, double: c.left === c.right, isNew: c.id === newId }));
  if (selected && g.chain.length) {
    const opt = g.playable.find((o) => o.id === selected);
    if (opt && opt.sides.includes('L')) items.unshift({ ghost: 'L', label: g.ends.left });
    if (opt && opt.sides.includes('R')) items.push({ ghost: 'R', label: g.ends.right });
  }
  return items;
}

/**
 * Serpentina conectada: a corrente vai da ponta esquerda para a direita; quando a
 * fileira acaba, a pedra da curva fica em pé e a próxima fileira volta no sentido
 * contrário, logo abaixo dela. Carroças ficam atravessadas (em pé) no meio da fileira.
 * Retorna posições em px (x pode ser negativo; minX corrige).
 */
function snakeLayout(items, u, W) {
  const g = Math.max(2, Math.round(u * 0.08));
  const placed = [];
  let dir = 1;
  let cy = u; // centro da fileira atual
  let x = 0; // indo para a direita: borda esquerda da próxima pedra
  let xr = 0; // indo para a esquerda: borda direita da próxima pedra
  let afterTurn = false;
  const usableW = Math.max(W, 4 * u);
  for (const it of items) {
    // logo depois da curva a carroça vai deitada para não bater na pedra em pé
    const asDouble = it.double && !afterTurn;
    const w = asDouble ? u : 2 * u;
    if (dir === 1) {
      if (x + w <= usableW - u - g || placed.length === 0) {
        placed.push(asDouble
          ? { it, x, y: cy - u, orient: 'v', flip: false }
          : { it, x, y: cy - u / 2, orient: 'h', flip: false });
        x += w + g;
        afterTurn = false;
      } else {
        placed.push({ it, x, y: cy - u / 2, orient: 'v', flip: false });
        xr = x + u;
        cy += 2 * u + g;
        dir = -1;
        afterTurn = true;
      }
    } else if (xr - w >= u + g) {
      placed.push(asDouble
        ? { it, x: xr - u, y: cy - u, orient: 'v', flip: false }
        : { it, x: xr - w, y: cy - u / 2, orient: 'h', flip: true });
      xr -= w + g;
      afterTurn = false;
    } else {
      placed.push({ it, x: xr - u, y: cy - u / 2, orient: 'v', flip: false });
      x = xr - u;
      cy += 2 * u + g;
      dir = 1;
      afterTurn = true;
    }
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of placed) {
    const pw = p.orient === 'v' ? u : 2 * u;
    const ph = p.orient === 'v' ? 2 * u : u;
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x + pw);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y + ph);
  }
  for (const p of placed) p.y -= minY;
  return { placed, u, minX, w: Math.ceil(maxX - minX), h: Math.ceil(maxY - minY) };
}

function renderBoard(newId) {
  const g = state.game;
  const board = $('#board');
  board.innerHTML = '';
  if (!g.chain.length) {
    const e = document.createElement('div'); e.className = 'board-empty';
    e.textContent = g.turn === g.you ? 'Mesa vazia — sua vez de abrir!' : `Esperando ${nameOf(g.turn)} abrir a mesa…`;
    board.appendChild(e);
    $('#ends-hint').textContent = '';
    return;
  }
  const items = boardItems(g, newId);
  const W = board.clientWidth - 8;
  const H = board.clientHeight - 8;
  let lay = null;
  // pedra no máximo ~1/9 da largura: cabem ao menos ~4 por fileira (menos curvas)
  const maxU = Math.max(12, Math.min(46, Math.floor(W / 9)));
  for (let u = maxU; u >= 10; u -= 2) {
    lay = snakeLayout(items, u, W);
    if (lay.h <= H && lay.w <= W) break;
  }
  const u = lay.u;
  board.style.setProperty('--u', `${u}px`);
  const inner = document.createElement('div');
  inner.className = 'board-inner';
  inner.style.width = `${lay.w}px`;
  inner.style.height = `${lay.h}px`;
  board.appendChild(inner);
  for (const pl of lay.placed) {
    const it = pl.it;
    let el;
    if (it.ghost) {
      el = document.createElement('button');
      el.className = 'ghost';
      el.style.width = `${pl.orient === 'v' ? u : 2 * u}px`;
      el.style.height = `${pl.orient === 'v' ? 2 * u : u}px`;
      el.textContent = it.label;
      el.setAttribute('aria-label', `Jogar na ponta ${it.ghost === 'L' ? 'esquerda' : 'direita'} (${it.label})`);
      el.onclick = () => playSelected(it.ghost);
    } else {
      el = makeTile(it.left, it.right, pl.orient, { flip: pl.flip });
    }
    el.style.position = 'absolute';
    el.style.left = `${pl.x - lay.minX}px`;
    el.style.top = `${pl.y}px`;
    if (it.isNew) el.classList.add('new');
    inner.appendChild(el);
  }
  $('#ends-hint').textContent = `pontas: ${g.ends.left} e ${g.ends.right}`;
}

function sortHand(hand) {
  return [...hand].sort((x, y) => {
    const [a1, b1] = parseId(x); const [a2, b2] = parseId(y);
    return a1 - a2 || b1 - b2;
  });
}

function renderHand() {
  const g = state.game;
  const hand = $('#hand');
  hand.innerHTML = '';
  const spec = g.you < 0;
  $('#spec-bar').classList.toggle('hidden', !spec);
  if (spec) {
    // espectador: o 1º jogador aparece embaixo, com as pedras viradas
    const box = document.createElement('div');
    box.className = `me-seat${g.turn === 0 && !g.roundOver ? ' turn' : ''}`;
    const nm = document.createElement('span'); nm.textContent = `${nameOf(0)} · ${g.handCounts[0]}`;
    const backs = document.createElement('div'); backs.className = 'backs';
    for (let k = 0; k < g.handCounts[0]; k++) backs.appendChild(makeTile(0, 0, 'v', { back: true }));
    box.append(nm, backs);
    hand.appendChild(box);
    const ts = $('#take-seats');
    ts.innerHTML = '';
    state.seats.forEach((seat) => {
      if (!seat.free || g.gameOver) return;
      const b = document.createElement('button');
      b.className = 'btn primary small';
      b.textContent = `Assumir o lugar de ${seat.name.replace(' (bot)', '')}`;
      b.onclick = () => socket.emit('takeSeat', { pid: seat.pid }, (r) => (r.ok ? toast('Você entrou na mesa!') : toast(r.error)));
      ts.appendChild(b);
    });
    $('#btn-draw').classList.add('hidden');
    prevHand = new Set();
    return;
  }
  const myTurn = g.turn === g.you && !g.roundOver;
  const playableIds = new Set(g.playable.map((o) => o.id));
  for (const id of sortHand(g.hand)) {
    const [a, b] = parseId(id);
    const el = makeTile(a, b, 'v', { button: true });
    if (myTurn) el.classList.add(playableIds.has(id) ? 'can' : 'dim');
    if (selected === id) el.classList.add('sel');
    if (prevHand.size && !prevHand.has(id)) el.classList.add('new-draw');
    el.onclick = () => onTileClick(id);
    hand.appendChild(el);
  }
  prevHand = new Set(g.hand);
  $('#btn-draw').classList.toggle('hidden', !g.canDraw);
}

function renderStatus() {
  const g = state.game;
  const st = $('#status');
  const myTurn = g.turn === g.you && !g.roundOver;
  $('.me-area').classList.toggle('turn', myTurn);
  if (g.roundOver) st.textContent = 'Fim da rodada';
  else if (myTurn) {
    if (g.requiredTile) st.textContent = `Sua vez! Abra com ${openName(g.requiredTile)}`;
    else if (g.canDraw) st.textContent = 'Nenhuma pedra encaixa… compre do dorme';
    else if (selected) st.textContent = 'Encaixa nas duas pontas — escolha onde';
    else st.textContent = 'Sua vez! Toque numa pedra destacada';
  } else st.textContent = `${g.you < 0 ? '👀 ' : ''}Vez de ${nameOf(g.turn)}`;
}

function renderSidePicker() {
  const g = state.game;
  const p = $('#side-picker');
  const opt = selected && g.playable.find((o) => o.id === selected);
  if (!opt || opt.sides.length < 2) { p.classList.add('hidden'); return; }
  p.classList.remove('hidden');
  $('#pick-left b').textContent = g.ends.left;
  $('#pick-right b').textContent = g.ends.right;
}
$('#pick-left').onclick = () => playSelected('L');
$('#pick-right').onclick = () => playSelected('R');
$('#pick-cancel').onclick = () => { selected = null; renderGame(); };

function onTileClick(id) {
  const g = state.game;
  if (g.roundOver) return;
  if (g.turn !== g.you) return toast(`Calma! É a vez de ${nameOf(g.turn)}.`);
  const opt = g.playable.find((o) => o.id === id);
  if (!opt) {
    if (g.requiredTile) return toast(`Abra com ${openName(g.requiredTile)}.`);
    return toast(g.canDraw ? 'Nenhuma encaixa — compre do dorme.' : 'Essa pedra não encaixa.');
  }
  if (opt.sides.length === 1) { selected = null; return emitPlay(id, opt.sides[0]); }
  selected = selected === id ? null : id;
  renderGame();
}
function playSelected(side) {
  if (!selected) return;
  const id = selected; selected = null;
  emitPlay(id, side);
}
function emitPlay(id, side) {
  socket.emit('play', { id, side }, (r) => { if (!r.ok) { toast(r.error); renderGame(); } });
}
$('#btn-draw').onclick = () => socket.emit('draw', {}, (r) => !r.ok && toast(r.error));

function processEvents() {
  const g = state.game;
  let newId = null;
  const fresh = g.log.filter((e) => e.seq > lastSeq);
  if (lastSeq === 0) { lastSeq = g.log.length ? g.log[g.log.length - 1].seq : 0; return null; }
  for (const e of fresh) {
    if (e.type === 'play') { newId = e.id; clack(); }
    else if (e.type === 'pass') toast(e.player === g.you ? 'Você passou a vez (sem pedra).' : `${nameOf(e.player)} passou! 🙅`);
    else if (e.type === 'draw' && e.player !== g.you) toast(`${nameOf(e.player)} comprou do dorme`, 1200);
    else if (e.type === 'round' && e.round > 1) toast(`Rodada ${e.round} — começa ${e.starter === g.you ? 'você' : nameOf(e.starter)}`, 2200);
  }
  if (fresh.length) lastSeq = fresh[fresh.length - 1].seq;
  return newId;
}

let lastTurnWasMine = false;
function renderGame() {
  if (!state || !state.game) return;
  const g = state.game;
  if (selected && !g.playable.some((o) => o.id === selected)) selected = null;
  const newId = processEvents();
  renderScores();
  renderOpponents();
  renderBoard(newId);
  renderHand();
  renderStatus();
  renderSidePicker();
  const mine = g.turn === g.you && !g.roundOver;
  if (mine && !lastTurnWasMine) { chime([523, 784], 0.09); if (navigator.vibrate) navigator.vibrate(30); }
  lastTurnWasMine = mine;
  renderRoundModal();
  $('#menu-code').textContent = state.code;
  $('#menu-lobby').classList.toggle('hidden', !isHost());
  $('#menu-public').classList.toggle('hidden', !isHost());
  $('#menu-public').textContent = state.isPublic ? '🔒 Tornar a sala privada' : '🌐 Tornar a sala pública';
}
window.addEventListener('resize', () => state && state.game && renderBoard(null));

// ---------------- fim de rodada ----------------
let shownRoundKey = null;
function renderRoundModal() {
  const g = state.game;
  const modal = $('#round-modal');
  if (!g.roundOver) { modal.classList.add('hidden'); shownRoundKey = null; clearInterval(roundTimer); return; }
  const key = `${g.round}-${!!g.gameOver}`;
  if (shownRoundKey === key) return;
  shownRoundKey = key;
  const ro = g.roundOver;
  const myTeam = g.teamMode ? g.you % 2 : g.you;
  const weWon = ro.team === myTeam;
  let title, sub;
  if (ro.reason === 'batida') {
    title = ro.winner === g.you ? 'Você bateu! 🎉' : `${nameOf(ro.winner)} bateu!`;
    const kinds = { simples: 'Batida simples', 'carroça': 'Batida de carroça!', 'lá-e-lô': 'Lá-e-lô!', cruzada: 'Cruzada!!' };
    sub = `${kinds[ro.kind]} · +${ro.points} ${ro.points === 1 ? 'ponto' : 'pontos'} para ${teamLabel(ro.team)}`;
  } else if (ro.kind === 'empate') {
    title = 'Jogo travado!'; sub = 'Empate nos pontos da mão — ninguém pontua.';
  } else {
    title = 'Jogo travado!';
    sub = `${teamLabel(ro.team)} ${g.teamMode || ro.team === g.you ? 'têm' : 'tem'} menos pontos na mão · +1 ponto`;
    if (!g.teamMode && ro.team === g.you) sub = 'Você tem menos pontos na mão · +1 ponto';
  }
  if (g.gameOver) {
    const champ = g.gameOver.team;
    title = champ === myTeam ? '🏆 Vitória!' : `🏆 ${teamLabel(champ)} ${g.teamMode ? 'venceram' : 'venceu'}!`;
    sub = `${sub}<br>Fim de partida.`;
    if (champ === myTeam) { confetti(); chime([523, 659, 784, 1046], 0.12); } else chime([392, 330], 0.2);
  } else if (weWon) chime([659, 988], 0.1);

  $('#round-title').textContent = title;
  $('#round-sub').innerHTML = sub;
  const hands = $('#round-hands');
  hands.innerHTML = '';
  ro.hands.forEach((h, i) => {
    const row = document.createElement('div'); row.className = 'round-hand';
    row.style.borderLeft = `4px solid ${seatColor(i, g.n)}`;
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = i === g.you ? 'Você' : nameOf(i);
    const tl = document.createElement('div'); tl.className = 'tiles';
    let sum = 0;
    h.forEach((id) => { const [a, b] = parseId(id); sum += a + b; tl.appendChild(makeTile(a, b, 'v')); });
    if (!h.length) tl.textContent = '— bateu —';
    const sm = document.createElement('span'); sm.className = 'sum'; sm.textContent = h.length ? `${sum} pts` : '';
    row.append(nm, tl, sm);
    hands.appendChild(row);
  });
  const sc = $('#round-scores'); sc.innerHTML = '';
  const teams = g.teamMode ? [viewSeat() % 2, 1 - (viewSeat() % 2)] : g.scores.map((_, i) => i);
  teams.forEach((t) => {
    const chip = document.createElement('div'); chip.className = 'score-chip';
    chip.style.setProperty('--team-color', TEAM_COLORS[t]);
    chip.innerHTML = `<span></span><span class="pts">${g.scores[t]}</span>`;
    chip.firstChild.textContent = teamLabel(t);
    sc.appendChild(chip);
  });
  const act = $('#round-actions'); act.innerHTML = '';
  clearInterval(roundTimer);
  if (!g.gameOver) {
    const cd = document.createElement('div'); cd.className = 'countdown';
    let left = 9;
    cd.textContent = `Próxima rodada em ${left}s`;
    roundTimer = setInterval(() => { left--; cd.textContent = left > 0 ? `Próxima rodada em ${left}s` : 'Começando…'; if (left <= 0) clearInterval(roundTimer); }, 1000);
    const b = document.createElement('button'); b.className = 'btn primary'; b.textContent = 'Próxima rodada agora';
    b.onclick = () => socket.emit('nextRound', {});
    if (g.you < 0) act.append(cd); else act.append(b, cd);
  } else if (isHost()) {
    const again = document.createElement('button'); again.className = 'btn primary big'; again.textContent = 'Jogar de novo';
    again.onclick = () => socket.emit('start', { targetScore: g.targetScore }, (r) => !r.ok && toast(r.error));
    const lobby = document.createElement('button'); lobby.className = 'btn'; lobby.textContent = 'Voltar ao lobby';
    lobby.onclick = () => socket.emit('backToLobby', {});
    act.append(again, lobby);
  } else {
    const w = document.createElement('p'); w.className = 'hint'; w.textContent = g.you < 0 ? 'Quando o anfitrião voltar ao lobby, você pode sentar para jogar.' : 'Esperando o anfitrião começar outra partida…';
    const l = document.createElement('button'); l.className = 'btn ghost'; l.textContent = 'Sair da sala'; l.onclick = leaveRoom;
    act.append(w, l);
  }
  modal.classList.remove('hidden');
}

function confetti() {
  const colors = ['#f4b63c', '#6cc3ff', '#ff7fa8', '#a6e36a', '#fff'];
  for (let i = 0; i < 80; i++) {
    const c = document.createElement('div'); c.className = 'confetti';
    c.style.left = `${Math.random() * 100}vw`;
    c.style.background = colors[i % colors.length];
    c.style.animationDuration = `${2 + Math.random() * 2}s`;
    c.style.animationDelay = `${Math.random() * 0.8}s`;
    document.body.appendChild(c);
    setTimeout(() => c.remove(), 5000);
  }
}

// ---------------- menu ----------------
function closeModals() { $('#menu').classList.add('hidden'); $('#round-modal').classList.add('hidden'); shownRoundKey = null; }
$('#btn-menu').onclick = () => $('#menu').classList.remove('hidden');
$$('[data-close-modal]').forEach((b) => (b.onclick = () => $('#menu').classList.add('hidden')));
$('#menu').addEventListener('click', (e) => e.target.id === 'menu' && $('#menu').classList.add('hidden'));
$('#menu-copy').onclick = () => copy(inviteUrl(state.code));
$('#menu-leave').onclick = () => { if (isSpectator() || confirm('Sair da sala? Um bot vai jogar no seu lugar.')) leaveRoom(); };
$('#menu-lobby').onclick = () => { if (confirm('Encerrar a partida para todos?')) { socket.emit('backToLobby', {}); $('#menu').classList.add('hidden'); } };
const soundBtn = $('#btn-sound');
const paintSound = () => (soundBtn.textContent = muted ? '🔇' : '🔊');
paintSound();
soundBtn.onclick = () => { muted = !muted; store.set('domino.muted', muted); paintSound(); };
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('#menu').classList.add('hidden'); if (selected) { selected = null; renderGame(); } }
});

$$('[data-open-theme]').forEach((b) => (b.onclick = () => {
  $('#menu').classList.add('hidden');
  renderThemePicker();
  $('#theme-modal').classList.remove('hidden');
}));
$('[data-close-theme]').onclick = () => $('#theme-modal').classList.add('hidden');
$('#theme-modal').addEventListener('click', (e) => e.target.id === 'theme-modal' && $('#theme-modal').classList.add('hidden'));

// Mantém o servidor do Render acordado enquanto alguém está numa sala
// (o plano gratuito "dorme" após 15 min sem tráfego e apaga as salas da memória).
setInterval(() => {
  if (session && document.visibilityState === 'visible') fetch('/healthz', { cache: 'no-store' }).catch(() => {});
}, 4 * 60 * 1000);
// Ao voltar para o app no celular, reconecta na hora em vez de esperar o timeout.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && session && !socket.connected) socket.connect();
});

// ---------------- salas públicas ----------------
socket.on('publicRooms', (list) => {
  const ul = $('#public-list');
  ul.innerHTML = '';
  $('#public-empty').classList.toggle('hidden', list.length > 0);
  for (const r of list) {
    const li = document.createElement('li');
    li.className = 'room-card';
    const info = document.createElement('div'); info.className = 'info';
    const title = document.createElement('span'); title.className = 'title';
    title.textContent = `Sala de ${r.host}`;
    const meta = document.createElement('div'); meta.className = 'meta';
    const pill = document.createElement('span');
    pill.className = `pill ${r.status === 'playing' ? 'play' : 'wait'}`;
    pill.textContent = r.status === 'playing' ? 'Em jogo' : r.canSit ? 'Esperando jogadores' : 'Mesa cheia';
    const dots = document.createElement('span'); dots.className = 'seats-dots';
    dots.title = `${r.seats}/4 na mesa`;
    for (let i = 0; i < 4; i++) {
      const d = document.createElement('i');
      if (i < r.humans) d.className = 'on'; else if (i < r.humans + r.bots) d.className = 'bot';
      dots.appendChild(d);
    }
    const cnt = document.createElement('span'); cnt.textContent = `${r.seats}/4${r.spectators ? ` · 👀 ${r.spectators}` : ''}`;
    meta.append(pill, dots, cnt);
    if (r.status === 'playing' && r.score) {
      const sc = document.createElement('span'); sc.textContent = `placar ${r.score.join(' x ')}`;
      meta.appendChild(sc);
    }
    info.append(title, meta);
    const btn = document.createElement('button');
    btn.className = r.canSit ? 'btn primary small' : 'btn small';
    btn.textContent = r.canSit ? 'Entrar' : 'Assistir';
    btn.setAttribute('aria-label', `${btn.textContent} na sala de ${r.host}`);
    btn.onclick = () => join(r.code, !r.canSit);
    li.append(info, btn);
    ul.appendChild(li);
  }
});
socket.on('connect', () => { if (show.browsing) socket.emit('browse'); });
show.browsing = undefined;
show($('.screen.active').id);
$('#menu-public').onclick = () => {
  socket.emit('setPublic', { isPublic: !state.isPublic }, (r) => {
    if (!r.ok) return toast(r.error);
    toast(state.isPublic ? 'Sala privada: saiu da lista.' : 'Sala pública: aparece na lista.');
  });
  $('#menu').classList.add('hidden');
};
// "Sala pública" vem ligada; a escolha de cada pessoa fica lembrada no aparelho
{
  const cp = $('#create-public');
  const saved = store.get('domino.public');
  if (saved !== null) cp.checked = !!saved;
  cp.onchange = () => store.set('domino.public', cp.checked);
}
