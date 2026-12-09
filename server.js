// ================================================================
// MVP Haiti FPS — servidor online (contas, amigos, esquadra, partidas)
// Rode com: node server.js
// Precisa primeiro: npm install ws
// ================================================================
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');

const DB_FILE = path.join(__dirname, 'accounts.json');
const PORT = process.env.PORT || 8080;

// ---------- "banco de dados" simples (arquivo JSON local) ----------
let DB = { nextId: 100000, accounts: {} }; // accounts: { "100000": {...} }
function loadDB() {
  try { DB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { /* primeira vez: sem arquivo ainda */ }
  if (!DB.nextId) DB.nextId = 100000;
  if (!DB.accounts) DB.accounts = {};
}
let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(DB_FILE, JSON.stringify(DB)); } catch (e) { console.error('erro ao salvar accounts.json:', e.message); }
  }, 250);
}
loadDB();

function findByUser(u) {
  u = String(u || '').trim();
  if (!u) return null;
  for (const id in DB.accounts) {
    const a = DB.accounts[id];
    if (String(id) === u || (a.user && a.user.toLowerCase() === u.toLowerCase())) return a;
  }
  return null;
}
function newAccount(user, pass) {
  const id = DB.nextId++;
  const acc = { id, user: user || ('MVP' + id), pass: String(pass || ''), name: user || ('MVP' + id), friends: [], pending: [], data: null, skin: 0 };
  DB.accounts[id] = acc;
  saveDB();
  return acc;
}

// ---------- estado em memória (quem tá online, esquadras, salas) ----------
const online = new Map();   // id -> ws
const squads = new Map();  // squadId -> { id, leader, members:[{id,name,skin,team}] }
let nextSquadId = 1;
const rooms = new Map();   // roomId -> { id, kind, mode, map, members:[...] }
let nextRoomId = 1;

function send(ws, o) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(o)); } catch (e) { } } }
function sendToId(id, o) { send(online.get(id), o); }
function squadOf(id) { for (const sq of squads.values()) if (sq.members.some(m => m.id === id)) return sq; return null; }
function broadcastSquad(sq) { for (const m of sq.members) sendToId(m.id, { t: 'squad', squad: { leader: sq.leader, members: sq.members } }); }

function meMsg(a) {
  return {
    t: 'me',
    friends: a.friends.map(id => { const f = DB.accounts[id]; return f ? { id: f.id, name: f.name, online: online.has(f.id) } : null; }).filter(Boolean),
    pending: a.pending.map(id => { const f = DB.accounts[id]; return f ? { id: f.id, name: f.name } : null; }).filter(Boolean),
    data: a.data
  };
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('MVP Haiti FPS — servidor online rodando. Contas: ' + Object.keys(DB.accounts).length + ' · Online agora: ' + online.size);
});
const wss = new WebSocket.Server({ server });

wss.on('connection', ws => {
  ws.accId = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const t = m.t;

    // ---- login / criar conta (não precisa estar logado) ----
    if (t === 'login' || t === 'reg') {
      let acc = findByUser(m.u);
      if (t === 'reg') {
        if (acc) { send(ws, { t: 'auth', ok: false, err: 'Esse nome já existe. Clique em ENTRAR, ou escolha outro nome.' }); return; }
        if (!m.u || !m.p) { send(ws, { t: 'auth', ok: false, err: 'Preencha nome e senha.' }); return; }
        acc = newAccount(m.u, m.p);
      } else {
        if (!acc) { send(ws, { t: 'auth', ok: false, err: 'Conta não encontrada. Clique em CRIAR CONTA.' }); return; }
        if (String(acc.pass) !== String(m.p)) { send(ws, { t: 'auth', ok: false, err: 'Senha errada.' }); return; }
      }
      const old = online.get(acc.id);
      if (old && old !== ws) { send(old, { t: 'kick' }); try { old.close(); } catch (e) { } }
      online.set(acc.id, ws); ws.accId = acc.id;
      send(ws, { t: 'auth', ok: true, id: acc.id, name: acc.name });
      send(ws, meMsg(acc));
      const sq = squadOf(acc.id); if (sq) broadcastSquad(sq);
      return;
    }

    // ---- tudo daqui pra baixo exige login ----
    const acc = ws.accId != null ? DB.accounts[ws.accId] : null;
    if (!acc) return;

    if (t === 'skin') { acc.skin = m.skin | 0; saveDB(); }

    else if (t === 'save') { acc.data = m.d; saveDB(); }

    else if (t === 'fadd') {
      const target = DB.accounts[m.id];
      if (!target || target.id === acc.id) return;
      if (!target.pending.includes(acc.id) && !target.friends.includes(acc.id)) { target.pending.push(acc.id); saveDB(); sendToId(target.id, meMsg(target)); }
    }

    else if (t === 'faccept') {
      const fromId = m.id;
      acc.pending = acc.pending.filter(x => x !== fromId);
      if (!acc.friends.includes(fromId)) acc.friends.push(fromId);
      const other = DB.accounts[fromId];
      if (other && !other.friends.includes(acc.id)) other.friends.push(acc.id);
      saveDB(); send(ws, meMsg(acc)); if (other) sendToId(other.id, meMsg(other));
    }

    else if (t === 'fdeny') { acc.pending = acc.pending.filter(x => x !== m.id); saveDB(); send(ws, meMsg(acc)); }

    else if (t === 'fdel') {
      acc.friends = acc.friends.filter(x => x !== m.id);
      const other = DB.accounts[m.id]; if (other) other.friends = other.friends.filter(x => x !== acc.id);
      saveDB(); send(ws, meMsg(acc)); if (other) sendToId(other.id, meMsg(other));
    }

    else if (t === 'prof') {
      const target = DB.accounts[m.id]; if (!target) return;
      let coins = 0, weapons = 0;
      try { const d = JSON.parse(target.data || '{}'); coins = d.c || 0; weapons = (d.o || []).length; } catch (e) { }
      send(ws, { t: 'prof', id: target.id, name: target.name, online: online.has(target.id), skin: target.skin || 0, coins, weapons, friends: target.friends.length });
    }

    else if (t === 'sqinv') {
      const target = DB.accounts[m.id];
      if (!target || !online.has(target.id)) return;
      sendToId(target.id, { t: 'sqask', from: acc.id, name: acc.name });
    }

    else if (t === 'sqyes') {
      const fromId = m.from, leaderAcc = DB.accounts[fromId]; if (!leaderAcc) return;
      let sq = squadOf(fromId);
      if (!sq) { sq = { id: nextSquadId++, leader: fromId, members: [{ id: fromId, name: leaderAcc.name, skin: leaderAcc.skin || 0, team: 'a' }] }; squads.set(sq.id, sq); }
      const already = squadOf(acc.id); if (already && already !== sq) { already.members = already.members.filter(x => x.id !== acc.id); if (!already.members.length) squads.delete(already.id); else broadcastSquad(already); }
      if (sq.members.length < 4 && !sq.members.some(x => x.id === acc.id)) sq.members.push({ id: acc.id, name: acc.name, skin: acc.skin || 0, team: 'a' });
      broadcastSquad(sq);
    }

    else if (t === 'sqkick') {
      const sq = squadOf(acc.id);
      if (sq && sq.leader === acc.id) { sq.members = sq.members.filter(x => x.id !== m.id); sendToId(m.id, { t: 'squad', squad: null }); broadcastSquad(sq); }
    }

    else if (t === 'sqleave') {
      const sq = squadOf(acc.id);
      if (sq) {
        sq.members = sq.members.filter(x => x.id !== acc.id);
        send(ws, { t: 'squad', squad: null });
        if (!sq.members.length) squads.delete(sq.id); else { if (sq.leader === acc.id) sq.leader = sq.members[0].id; broadcastSquad(sq); }
      }
    }

    else if (t === 'go') {
      const sq = squadOf(acc.id);
      if (!sq || sq.leader !== acc.id) return;
      const room = {
        id: nextRoomId++, kind: m.kind, mode: m.mode, map: m.map,
        members: sq.members.map((x, i) => ({ id: x.id, name: x.name, skin: x.skin, team: (m.kind === 'pvp' || m.kind === 'versus') ? (i % 2 ? 'b' : 'a') : 'a' }))
      };
      rooms.set(room.id, room);
      for (const x of room.members) sendToId(x.id, { t: 'start', kind: room.kind, mode: room.mode, map: room.map, members: room.members, room: room.id });
    }

    else if (t === 'roomleave') { /* cliente voltou ao menu: nada pra persistir */ }

    else if (t === 'rel') {
      const sq = squadOf(acc.id);
      if (sq) for (const x of sq.members) if (x.id !== acc.id) sendToId(x.id, { t: 'rel', from: acc.id, d: m.d });
    }

    else if (t === 'sqemote') {
      const sq = squadOf(acc.id);
      if (sq) for (const x of sq.members) if (x.id !== acc.id) sendToId(x.id, { t: 'sqemote', from: acc.id, id: m.id });
    }

    else if (t === 'vsig') { sendToId(m.to, { t: 'vsig', from: acc.id, d: m.d }); }

    else if (t === 'watch') { /* modo espectador: não incluído nesta versão do servidor */ }
  });

  ws.on('close', () => {
    if (ws.accId != null && online.get(ws.accId) === ws) {
      online.delete(ws.accId);
      const sq = squadOf(ws.accId);
      if (sq) broadcastSquad(sq);
    }
  });
});

server.listen(PORT, () => console.log('Servidor MVP Haiti FPS rodando na porta ' + PORT + ' — contas salvas: ' + Object.keys(DB.accounts).length));
