// Kick-Off Biel Quiz – Live-Quiz-Server ohne Abhängigkeiten (Node >= 18)
// Echtzeit über Server-Sent Events, Aktionen über POST /api.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PIN = String(process.env.ADMIN_PIN || '1234');
const QFILE = path.join(__dirname, 'questions.json');
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

// ---------- Zustand (im Arbeitsspeicher) ----------
let questions = JSON.parse(fs.readFileSync(QFILE, 'utf8')); // {rev, list:[{t,o,c}]}
let state = { phase: 'lobby', q: 0, solved: {}, round: 'r' + Date.now() };
let players = {}; // uid -> {uid, round, name, av, ans:{qi:[...]}}
const clients = new Set(); // {res, uid, admin}

const pinOk = p => typeof p === 'string' && p.length > 0 &&
  crypto.timingSafeEqual(Buffer.from(crypto.createHash('sha256').update(p).digest()),
                         Buffer.from(crypto.createHash('sha256').update(ADMIN_PIN).digest()));

// Was ein bestimmter Client sehen darf
function snapshot(c) {
  const live = state.phase === 'question';
  const P = {};
  for (const [uid, p] of Object.entries(players)) {
    const ans = {};
    for (const [k, v] of Object.entries(p.ans || {})) {
      // Während eine Frage läuft, sehen Teilnehmende fremde Antworten nicht.
      if (live && +k === state.q && !c.admin && uid !== c.uid) ans[k] = ['?'];
      else ans[k] = v;
    }
    P[uid] = { uid, round: p.round, name: p.name, av: p.av, ans };
  }
  const Q = { rev: questions.rev, list: questions.list.map(q => ({ t: q.t, o: q.o })) };
  const out = { S: state, Q, P, admin: !!c.admin };
  if (c.admin) out.SOL = { rev: questions.rev, list: questions.list.map(q => ({ c: q.c })) };
  return out;
}
function send(c) { try { c.res.write('data: ' + JSON.stringify(snapshot(c)) + '\n\n'); } catch (e) {} }
function broadcast() { for (const c of clients) send(c); }
setInterval(() => { for (const c of clients) { try { c.res.write(': ping\n\n'); } catch (e) {} } }, 20000);

function cleanName(s) { return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 24); }
function validQuestions(list) {
  if (!Array.isArray(list) || !list.length || list.length > 100) return null;
  const out = [];
  for (const q of list) {
    if (!q || !Array.isArray(q.o) || q.o.length < 2 || q.o.length > 8) return null;
    out.push({
      t: String(q.t || '').trim().slice(0, 300) || 'Frage',
      o: q.o.map(s => String(s || '').trim().slice(0, 200)),
      c: q.o.map((_, i) => !!(q.c && q.c[i]))
    });
  }
  return out;
}

// ---------- Aktionen ----------
function act(b) {
  const a = b.action, uid = typeof b.uid === 'string' ? b.uid.slice(0, 64) : '';
  if (a === 'ping') return {};
  if (a === 'login') return pinOk(b.pin) ? {} : { error: 'Falscher PIN.' };
  if (a === 'join') {
    const name = cleanName(b.name);
    if (!uid || !name) return { error: 'Bitte gib deinen Namen ein.' };
    const old = players[uid];
    players[uid] = { uid, round: state.round, name, av: Math.max(0, Math.min(7, +b.av || 0)),
      ans: old && old.round === state.round ? old.ans : (old && old.round === '_' && old.prev === state.round ? old.ans : {}) };
    return {};
  }
  if (a === 'edit') {
    const p = players[uid]; if (!p) return {};
    if (state.phase !== 'lobby') return { error: 'Nur in der Lobby möglich.' };
    p.prev = p.round; p.round = '_'; return {};
  }
  if (a === 'answer') {
    const p = players[uid];
    if (!p || p.round !== state.round) return { error: 'Bitte zuerst anmelden.' };
    if (state.phase !== 'question') return { error: 'Die Frage ist bereits geschlossen.' };
    const n = questions.list[state.q].o.length;
    const sel = [...new Set((Array.isArray(b.sel) ? b.sel : []).map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < n))].sort();
    p.ans = { ...p.ans, [state.q]: sel };
    return {};
  }
  // --- ab hier nur Spielleitung ---
  if (!pinOk(b.pin)) return { error: 'Kein Zugriff (PIN).' };
  const n = questions.list.length;
  if (a === 'start') state = { ...state, phase: 'question', q: 0, solved: {} };
  else if (a === 'close' && state.phase === 'question')
    state = { ...state, phase: 'reveal', solved: { ...state.solved, [state.q]: { c: questions.list[state.q].c } } };
  else if (a === 'rank' && state.phase === 'reveal') state = { ...state, phase: 'ranking' };
  else if (a === 'next' && (state.phase === 'reveal' || state.phase === 'ranking'))
    state = state.q + 1 < n ? { ...state, phase: 'question', q: state.q + 1 } : { ...state, phase: 'end' };
  else if (a === 'reset') state = { phase: 'lobby', q: 0, solved: {}, round: 'r' + Date.now() };
  else if (a === 'save') {
    const list = validQuestions(b.list);
    if (!list) return { error: 'Ungültige Fragen (mind. 1 Frage, je 2–8 Antworten).' };
    questions = { rev: Math.max(Date.now(), (questions.rev || 0) + 1), list };
    if (state.q >= list.length) state = { ...state, q: list.length - 1 };
    try { fs.writeFileSync(QFILE, JSON.stringify(questions, null, 2)); } catch (e) {}
    return { rev: questions.rev, list };
  }
  else if (a === 'restore') {
    // Nach einem Neustart: Fragen aus dem Browser der Spielleitung wiederherstellen
    const list = validQuestions(b.list);
    if (list && +b.rev > (questions.rev || 0)) {
      questions = { rev: +b.rev, list };
      try { fs.writeFileSync(QFILE, JSON.stringify(questions, null, 2)); } catch (e) {}
    }
    return {};
  }
  else return { error: 'Aktion im aktuellen Spielschritt nicht möglich.' };
  return {};
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200); return res.end('ok'); }
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const c = { res, uid: (url.searchParams.get('uid') || '').slice(0, 64), admin: pinOk(url.searchParams.get('pin') || '') };
    clients.add(c); send(c);
    req.on('close', () => clients.delete(c));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 200000) req.destroy(); });
    req.on('end', () => {
      let r;
      try { r = act(JSON.parse(body || '{}')); } catch (e) { r = { error: 'Ungültige Anfrage.' }; }
      res.writeHead(r.error ? 400 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
      if (!r.error) broadcast();
    });
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(INDEX);
  }
  res.writeHead(404); res.end('Nicht gefunden');
});
server.listen(PORT, () => console.log('Kick-Off Biel Quiz läuft auf Port ' + PORT));
