import 'dotenv/config';
import http from 'http';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import multer from 'multer';
import { Server as SocketIOServer } from 'socket.io';
import nodemailer from 'nodemailer';
import { nanoid } from 'nanoid';
import path from 'path';
import fs from 'fs/promises';
import crypto from 'crypto';
import { readJson, updateJson, writeJson, dataPath } from './lib/storage.js';

const PORT = Number(process.env.PORT || 3001);
const PUBLIC_URL = process.env.PUBLIC_URL || '';
const UPLOAD_DIR = path.join(process.cwd(), 'uploads');
const HEARTBEAT_MS = 8000; // clients already ping every 8s
// 15s TTL can be too aggressive in production (mobile / Wi‑Fi jitter) and may cause
// false "offline" -> reassignment -> "elugró / vibráló" üzenetek. Give a wider grace.
const ONLINE_TTL_MS = 45000; // UI considers online if lastSeen < 45s

function now(){ return Date.now(); }
function lower(s){ return String(s||'').trim().toLowerCase(); }
function safeStr(s){ return String(s||''); }
function clampStr(s, max=2000){
  const x = safeStr(s);
  return x.length > max ? x.slice(0, max) : x;
}
function sha256hex(s){
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function publicAbs(p){
  if(!p) return '';
  if(/^https?:\/\//i.test(p)) return p;
  return PUBLIC_URL ? (PUBLIC_URL.replace(/\/$/, '') + p) : p;
}

async function ensureFiles(){
  await fs.mkdir(dataPath(''), { recursive: true });
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const seeds = [
    ['threads.json', { threads: {}, assignments: {}, queue: [] }],
    ['audit.json', { entries: [] }],
    ['extra_users.json', { users: [] }],
    ['bans.json', { operators: {} }],
    ['internal_chat.json', { messages: [] }],
    ['users.json', { users: [] }],
    ['profiles.json', { profiles: [] }]
  ];
  for(const [f, v] of seeds){
    const cur = await readJson(f, null);
    if(cur === null) await writeJson(f, v);
  }
}

await ensureFiles();

function buildPublicUrl(p){
  if(!p) return '';
  if(/^https?:\/\//i.test(p)) return p;
  if(PUBLIC_URL){
    return PUBLIC_URL.replace(/\/$/,'') + (p.startsWith('/')?p:'/'+p);
  }
  return p;
}

function makeMailer(){
  const host = process.env.SMTP_HOST;
  const port = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : null;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if(!host || !user || !pass) return null;
  return nodemailer.createTransport({
    host,
    port: port || 587,
    secure: Boolean(process.env.SMTP_SECURE === 'true'),
    auth: { user, pass }
  });
}

const mailer = makeMailer();
const MAIL_FROM = process.env.MAIL_FROM || 'titkosvagy@titkosvagy.com';

const app = express();
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/health', (_req, res) => res.json({ ok: true, ts: now() }));

// Static
app.use('/uploads', express.static(UPLOAD_DIR));
app.use(express.static(path.join(process.cwd(), 'public')));

const upload = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, cb) => {
      try{ await fs.mkdir(UPLOAD_DIR, { recursive: true }); }catch(e){}
      cb(null, UPLOAD_DIR);
    },
    filename: (_req, file, cb) => {
      const ext = (path.extname(file.originalname || '') || '').slice(0, 12);
      cb(null, `${Date.now()}_${nanoid(10)}${ext || ''}`);
    }
  }),
  limits: {
    fileSize: Number(process.env.UPLOAD_MAX_BYTES || (200 * 1024 * 1024)) // 200MB default
  }
});

app.post('/api/upload', upload.single('file'), (req, res) => {
  try{
    if(!req.file) return res.status(400).json({ ok: false, err: 'missing_file' });
    const rel = '/uploads/' + req.file.filename;
    res.json({ ok: true, path: buildPublicUrl(rel), rel });
  }catch(e){
    res.status(500).json({ ok: false, err: 'upload_failed' });
  }
});

// ---- Data helpers ----
async function loadThreads(){
  return readJson('threads.json', { threads: {}, assignments: {}, queue: [] });
}
async function saveThreads(next){
  await writeJson('threads.json', next);
}
async function loadAudit(){
  return readJson('audit.json', { entries: [] });
}
async function appendAudit(entry){
  await updateJson('audit.json', { entries: [] }, (cur) => {
    cur.entries = Array.isArray(cur.entries) ? cur.entries : [];
    cur.entries.push(entry);
    // keep last 200k entries
    if(cur.entries.length > 200000) cur.entries = cur.entries.slice(-200000);
    return cur;
  });
}
async function loadExtraUsers(){
  return readJson('extra_users.json', { users: [] });
}
async function loadBans(){
  return readJson('bans.json', { operators: {} });
}
async function saveBans(next){
  await writeJson('bans.json', next);
}
async function loadInternalChat(){
  return readJson('internal_chat.json', { messages: [] });
}
async function saveInternalChat(next){
  await writeJson('internal_chat.json', next);
}
async function loadUsers(){
  return readJson('users.json', { users: [] });
}
async function saveUsers(next){
  await writeJson('users.json', next);
}
async function loadProfiles(){
  return readJson('profiles.json', { profiles: [] });
}
async function saveProfiles(next){
  await writeJson('profiles.json', next);
}

function splitThreadId(threadId){
  const parts = String(threadId||'').split('__');
  const userId = parts.shift() || '';
  const profileNick = parts.join('__') || '';
  return { userId, profileNick };
}

function dayKey(ts){
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,'0');
  const da = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${da}`;
}

const presence = { users: new Map(), operators: new Map() };

// ---- REST APIs used by existing UIs ----
app.get('/api/extra-users', async (_req, res) => {
  const eu = await loadExtraUsers();
  res.json({ ok: true, users: Array.isArray(eu.users) ? eu.users : [] });
});

app.post('/api/extra-users', async (req, res) => {
  const email = safeStr(req.body?.email).trim();
  const id = safeStr(req.body?.id).trim();
  const password = safeStr(req.body?.password);
  if(!email || !id || !password) return res.status(400).json({ ok: false, err: 'missing_fields' });

  await updateJson('extra_users.json', { users: [] }, (cur) => {
    cur.users = Array.isArray(cur.users) ? cur.users : [];
    const key = lower(email);
    if(cur.users.some(u => lower(u?.email) === key)){
      return cur; // already exists
    }
    cur.users.push({ email, id, role: 'operator', pwdPlain: password, createdAt: now() });
    return cur;
  });

  res.json({ ok: true });
});

app.get('/api/active-users', async (_req, res) => {
  // online users are driven by socket presence (memory)
  const list = Array.from(presence.users.values())
    .filter(u => now() - (u.lastSeen||0) < ONLINE_TTL_MS)
    .map(u => ({
      email: u.userId,
      userId: u.userId,
      nick: u.nick || '',
      city: u.city || '',
      county: u.county || '',
      transport: u.transport || '',
      age: u.age || '',
      profilePic: u.profilePic || ''
    }));
  res.json({ ok: true, users: list });
});

app.get('/api/audit/operators', async (_req, res) => {
  const a = await loadAudit();
  const set = new Set();
  for(const e of (a.entries||[])){
    if(e && e.operatorId) set.add(String(e.operatorId));
  }
  res.json({ ok: true, operators: Array.from(set).sort() });
});

app.get('/api/audit', async (req, res) => {
  const operatorId = safeStr(req.query?.operatorId).trim();
  const a = await loadAudit();
  let entries = Array.isArray(a.entries) ? a.entries : [];
  if(operatorId){
    const key = lower(operatorId);
    entries = entries.filter(x => lower(x.operatorId) === key);
  }
  res.json({ ok: true, entries: entries.slice(-5000) });
});

app.get('/api/audit/all', async (_req, res) => {
  const a = await loadAudit();
  const entries = Array.isArray(a.entries) ? a.entries : [];
  res.json({ ok: true, entries: entries.slice(-8000) });
});

app.get('/api/thread', async (req, res) => {
  const threadId = safeStr(req.query?.threadId).trim();
  if(!threadId) return res.status(400).json({ ok: false, err: 'missing_threadId' });
  const store = await loadThreads();
  const t = store.threads?.[threadId];
  if(!t) return res.json({ ok: false, err: 'not_found' });
  res.json({ ok: true, thread: t });
});

app.get('/api/stats/operators', async (_req, res) => {
  const store = await loadThreads();
  const threads = store.threads || {};
  const sevenDaysAgo = now() - (7*24*60*60*1000);
  const stats = {};

  for(const tid of Object.keys(threads)){
    const t = threads[tid];
    const op = t?.operatorId ? String(t.operatorId) : '';
    if(!op) continue;
    stats[op] = stats[op] || { total7: 0, conv7: 0, weekTotal: 0, received7: 0, replied7: 0 };

    const msgs = Array.isArray(t.messages) ? t.messages : [];
    let has7 = false;
    for(const m of msgs){
      if(!m || !m.ts) continue;
      if(m.ts >= sevenDaysAgo){
        has7 = true;
        stats[op].total7 += 1;
        if(String(m.from||'') === 'client' || String(m.from||'') === 'user') stats[op].received7 += 1;
        if(String(m.from||'') === 'operator') stats[op].replied7 += 1;
      }
    }
    if(has7) stats[op].conv7 += 1;

    // Week total = current ISO week total messages (operator+client)
    // We'll approximate: last 7 days is fine; UI expects a number.
    stats[op].weekTotal = stats[op].total7;
  }

  res.json({ ok: true, stats });
});

app.get('/api/stats/operator', async (req, res) => {
  const operatorId = safeStr(req.query?.operatorId).trim();
  if(!operatorId) return res.status(400).json({ ok: false, err: 'missing_operatorId' });
  const all = (await fetchLocal('/api/stats/operators')).stats || {};
  const st = all[operatorId] || all[operatorId.toLowerCase()] || { total7: 0, conv7: 0, weekTotal: 0, received7: 0, replied7: 0 };
  res.json({ ok: true, stats: st });
});

// helper: reuse logic without making actual HTTP request
async function fetchLocal(_dummy){
  const store = await loadThreads();
  const threads = store.threads || {};
  const sevenDaysAgo = now() - (7*24*60*60*1000);
  const stats = {};
  for(const tid of Object.keys(threads)){
    const t = threads[tid];
    const op = t?.operatorId ? String(t.operatorId) : '';
    if(!op) continue;
    stats[op] = stats[op] || { total7: 0, conv7: 0, weekTotal: 0, received7: 0, replied7: 0 };
    const msgs = Array.isArray(t.messages) ? t.messages : [];
    let has7 = false;
    for(const m of msgs){
      if(m?.ts >= sevenDaysAgo){
        has7 = true;
        stats[op].total7 += 1;
        if(String(m.from||'') === 'client' || String(m.from||'') === 'user') stats[op].received7 += 1;
        if(String(m.from||'') === 'operator') stats[op].replied7 += 1;
      }
    }
    if(has7) stats[op].conv7 += 1;
    stats[op].weekTotal = stats[op].total7;
  }
  return { ok: true, stats };
}

// ---- Socket.IO (real-time chat + triggers + internal chat) ----
const httpServer = http.createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: { origin: true, credentials: true }
});

// In-memory socket maps
const socketsByUser = new Map(); // userId -> Set(socket)
const socketsByOperator = new Map(); // operatorEmail -> Set(socket)
const socketsByStaff = new Set(); // admin+supervisor sockets

function addSock(map, key, sock){
  if(!map.has(key)) map.set(key, new Set());
  map.get(key).add(sock);
}
function delSock(map, key, sock){
  const set = map.get(key);
  if(!set) return;
  set.delete(sock);
  if(set.size===0) map.delete(key);
}

function isOnlineOperator(operatorId){
  const p = presence.operators.get(operatorId);
  return !!(p && (now() - (p.lastSeen||0) < ONLINE_TTL_MS));
}

function touchOperator(operatorId){
  if(!operatorId) return;
  presence.operators.set(String(operatorId), { operatorId: String(operatorId), lastSeen: now() });
}

function touchUser(userId, patch = null){
  if(!userId) return;
  const prev = presence.users.get(userId) || { userId, lastSeen: 0 };
  presence.users.set(userId, Object.assign({}, prev, patch||{}, { userId, lastSeen: now() }));
}

async function isBanned(operatorId){
  const bans = await loadBans();
  const key = lower(operatorId);
  const it = bans.operators?.[key] || null;
  if(!it) return false;
  if(it.permanent) return true;
  if(it.until && now() < it.until) return true;
  return false;
}

async function pickOperator(){
  // pick least-loaded online operator
  const store = await loadThreads();
  const assignments = store.assignments || {};
  const load = {};
  for(const tid of Object.keys(assignments)){
    const op = assignments[tid];
    if(!op) continue;
    load[op] = (load[op]||0) + 1;
  }
  const online = Array.from(presence.operators.keys()).filter(isOnlineOperator);
  const eligible = [];
  for(const op of online){
    if(await isBanned(op)) continue;
    eligible.push(op);
  }
  eligible.sort((a,b)=> (load[a]||0) - (load[b]||0) || a.localeCompare(b));
  return eligible[0] || null;
}

async function ensureAssignedServer(threadId){
  const store = await loadThreads();
  store.assignments = store.assignments || {};
  let op = store.assignments[threadId] || store.threads?.[threadId]?.operatorId || null;
  if(op && isOnlineOperator(op) && !(await isBanned(op))){
    return op;
  }
  // try pick new
  const picked = await pickOperator();
  if(picked){
    store.assignments[threadId] = picked;
    if(store.threads?.[threadId]) store.threads[threadId].operatorId = picked;
    await saveThreads(store);
    return picked;
  }
  // queue
  store.queue = Array.isArray(store.queue) ? store.queue : [];
  if(!store.queue.includes(threadId)) store.queue.push(threadId);
  await saveThreads(store);
  return null;
}

function emitToOperator(operatorId, evt, payload){
  const set = socketsByOperator.get(operatorId);
  if(!set) return;
  for(const s of set){
    try{ s.emit(evt, payload); }catch(e){}
  }
}
function emitToUser(userId, evt, payload){
  const set = socketsByUser.get(userId);
  if(!set) return;
  for(const s of set){
    try{ s.emit(evt, payload); }catch(e){}
  }
}

async function sendOperatorThreads(operatorId){
  const store = await loadThreads();
  const threads = store.threads || {};
  const out = [];
  for(const tid of Object.keys(threads)){
    const t = threads[tid];
    if(!t || lower(t.operatorId) !== lower(operatorId)) continue;
    out.push({
      threadId: tid,
      userId: t.userId,
      profileNick: t.profileNick,
      userMeta: t.userMeta || {},
      profileMeta: t.profileMeta || {}
    });
  }
  emitToOperator(operatorId, 'operator:threads', { threads: out });
}

async function unassignFromOperator(operatorId, reason='reassign'){
  const store = await loadThreads();
  store.assignments = store.assignments || {};
  for(const tid of Object.keys(store.assignments)){
    if(lower(store.assignments[tid]) === lower(operatorId)){
      delete store.assignments[tid];
      if(store.threads?.[tid]) store.threads[tid].operatorId = '';
      emitToOperator(operatorId, 'operator:unassignThread', { threadId: tid, reason });
      // queue for reassignment
      store.queue = Array.isArray(store.queue) ? store.queue : [];
      if(!store.queue.includes(tid)) store.queue.push(tid);
    }
  }
  await saveThreads(store);
}

async function flushQueue(){
  const store = await loadThreads();
  store.queue = Array.isArray(store.queue) ? store.queue : [];
  const pending = store.queue.slice();
  store.queue = [];
  for(const tid of pending){
    const op = await ensureAssignedServer(tid);
    if(!op){
      // still no operator
      store.queue.push(tid);
      continue;
    }
    try{
      const t = store.threads?.[tid];
      if(t) emitToOperator(op, 'chat:syncThread', { threadId: tid, messages: t.messages || [], userMeta: t.userMeta || {}, profileNick: t.profileNick });
      await sendOperatorThreads(op);
    }catch(e){}
  }
  await saveThreads(store);
}

async function persistMessage({ threadId, userId, profileNick, operatorId, from, text, img, meta, id }){
  const msgId = (id ? String(id) : ((meta && meta.id) ? String(meta.id) : nanoid(10)));
  const msg = {
    id: msgId,
    from,
    text: clampStr(text, 5000),
    img: img ? String(img) : '',
    ts: now(),
    meta: meta || null
  };
  await updateJson('threads.json', { threads: {}, assignments: {}, queue: [] }, (cur) => {
    cur.threads = cur.threads || {};
    cur.assignments = cur.assignments || {};
    const t = cur.threads[threadId] || {
      threadId,
      userId,
      profileNick,
      operatorId: operatorId || '',
      userMeta: {},
      profileMeta: {},
      messages: []
    };
    t.userId = userId;
    t.profileNick = profileNick;
    if(operatorId) t.operatorId = operatorId;
    t.messages = Array.isArray(t.messages) ? t.messages : [];
    // Dedupe: if client resends the same message id (reconnect / retry), don't append again.
    if(!t.messages.some(m => m && String(m.id) === msgId)){
      t.messages.push(msg);
    }
    if(t.messages.length > 2000) t.messages = t.messages.slice(-2000);
    cur.threads[threadId] = t;
    if(operatorId) cur.assignments[threadId] = operatorId;
    return cur;
  });
  return msg;
}

async function getThread(threadId){
  const store = await loadThreads();
  return store.threads?.[threadId] || null;
}

io.on('connection', (socket) => {
  socket.on('auth:login', async (p) => {
    try{
      const role = safeStr(p?.role).trim();
      socket.data.role = role;

      if(role === 'user'){
        const userId = lower(p?.userId || p?.email);
        if(!userId){ socket.emit('auth:denied', { reason:'missing_userId' }); return; }
        socket.data.userId = userId;
        socket.data.nick = safeStr(p?.nick || '');
        socket.data.city = safeStr(p?.city || '');
        socket.data.county = safeStr(p?.county || '');
        socket.data.transport = safeStr(p?.transport || '');
        socket.data.age = p?.age ?? '';
        socket.data.profilePic = safeStr(p?.profilePic || '');
        addSock(socketsByUser, userId, socket);
        presence.users.set(userId, { userId, lastSeen: now(), nick: socket.data.nick, city: socket.data.city, county: socket.data.county, transport: socket.data.transport, age: socket.data.age, profilePic: socket.data.profilePic });
        return;
      }

      if(role === 'operator'){
        const email = lower(p?.email);
        if(!email){ socket.emit('auth:denied', { reason:'missing_email' }); return; }
        if(await isBanned(email)){
          socket.emit('operator:banned', { operatorId: email });
          socket.disconnect(true);
          return;
        }
        socket.data.email = email;
        socket.data.id = safeStr(p?.id || '');
        addSock(socketsByOperator, email, socket);
        presence.operators.set(email, { operatorId: email, lastSeen: now() });
        await sendOperatorThreads(email);
        await flushQueue();
        return;
      }

      if(role === 'admin' || role === 'supervisor'){
        socket.data.email = lower(p?.email || '');
        socket.data.id = safeStr(p?.id || '');
        socketsByStaff.add(socket);
        return;
      }

      socket.emit('auth:denied', { reason:'unknown_role' });
    }catch(e){
      socket.emit('auth:denied', { reason:'error' });
    }
  });

  socket.on('operator:ping', async (_p) => {
    const role = socket.data.role;
    if(role !== 'operator') return;
    const op = socket.data.email;
    if(!op) return;
    if(await isBanned(op)){
      socket.emit('operator:banned', { operatorId: op });
      socket.disconnect(true);
      return;
    }
    touchOperator(op);
    // keep queue moving
    await flushQueue();
  });

  socket.on('operator:fetchThread', async (p) => {
    const role = socket.data.role;
    if(role !== 'operator') return;
    const threadId = safeStr(p?.threadId).trim();
    if(!threadId) return;
    touchOperator(socket.data.email);
    const t = await getThread(threadId);
    if(!t) return;
    socket.emit('chat:syncThread', { threadId, messages: t.messages || [], userMeta: t.userMeta || {}, profileNick: t.profileNick });
  });

  socket.on('operator:releaseThread', async (p) => {
    const role = socket.data.role;
    if(role !== 'operator') return;
    const op = socket.data.email;
    const threadId = safeStr(p?.threadId).trim();
    if(!op || !threadId) return;
    touchOperator(op);
    await updateJson('threads.json', { threads: {}, assignments: {}, queue: [] }, (cur) => {
      cur.assignments = cur.assignments || {};
      if(lower(cur.assignments[threadId]) === lower(op)) delete cur.assignments[threadId];
      if(cur.threads?.[threadId]) cur.threads[threadId].operatorId = '';
      cur.queue = Array.isArray(cur.queue) ? cur.queue : [];
      if(!cur.queue.includes(threadId)) cur.queue.push(threadId);
      return cur;
    });
    socket.emit('operator:backToWaiting', { threadId });
    await flushQueue();
  });

  socket.on('operator:handled', async (_p) => {
    // operator finished current; just nudge waiting status
    if(socket.data.role !== 'operator') return;
    touchOperator(socket.data.email);
    socket.emit('operator:backToWaiting', { ok:true });
    await flushQueue();
  });

  socket.on('chat:userMessage', async (p) => {
    try{
      const userId = lower(p?.userId);
      const threadId = safeStr(p?.threadId).trim();
      const profileNick = safeStr(p?.profileNick).trim();
      if(!userId || !threadId || !profileNick) return;

      // Update presence + persist a stable userMeta snapshot into the thread so operator UI can show
      // nick/age/county/city/transport/profilePic reliably.
      const userMetaPatch = {
        nick: safeStr(p?.nick || p?.userMeta?.nick || ''),
        city: safeStr(p?.city || p?.userMeta?.city || ''),
        county: safeStr(p?.county || p?.userMeta?.county || ''),
        transport: safeStr(p?.transport || p?.userMeta?.transport || ''),
        age: p?.age ?? (p?.userMeta?.age ?? ''),
        profilePic: safeStr(p?.profilePic || p?.userMeta?.profilePic || '')
      };
      touchUser(userId, userMetaPatch);
      await updateJson('threads.json', { threads: {}, assignments: {}, queue: [] }, (cur) => {
        cur.threads = cur.threads || {};
        const t = cur.threads[threadId] || { threadId, userId, profileNick, operatorId: '', userMeta: {}, profileMeta: {}, messages: [] };
        t.userId = userId;
        t.profileNick = profileNick;
        t.userMeta = Object.assign({}, t.userMeta || {}, userMetaPatch);
        cur.threads[threadId] = t;
        return cur;
      });

      const op = await ensureAssignedServer(threadId);
      const msg = await persistMessage({
        threadId,
        userId,
        profileNick,
        operatorId: op || '',
        from: 'client',
        text: p?.text || '',
        img: p?.img || '',
        meta: Object.assign({}, (p?.meta || null), (p?.id ? { id: String(p.id) } : null)),
        id: p?.id
      });

      await appendAudit({
        operatorId: op || '',
        threadId,
        profileNick,
        userId,
        direction: 'in',
        text: msg.text,
        img: msg.img,
        ts: msg.ts,
        meta: msg.meta || null
      });

      if(op){
        const t = await getThread(threadId);
        emitToOperator(op, 'chat:incoming', {
          threadId,
          userId,
          profileNick,
          text: msg.text,
          img: msg.img,
          meta: msg.meta,
          userMeta: t?.userMeta || presence.users.get(userId) || {}
        });
        await sendOperatorThreads(op);
      }
    }catch(e){}
  });

  socket.on('chat:operatorMessage', async (p) => {
    try{
      const op = socket.data.role === 'operator' ? socket.data.email : lower(p?.operatorId);
      const threadId = safeStr(p?.threadId).trim();
      // Some older operator UIs only send threadId, so derive missing fields.
      const derived = splitThreadId(threadId);
      const userId = lower(p?.userId || derived.userId);
      const profileNick = safeStr(p?.profileNick || derived.profileNick).trim();
      if(!op || !threadId || !userId || !profileNick) return;

      touchOperator(op);

      const msg = await persistMessage({
        threadId,
        userId,
        profileNick,
        operatorId: op,
        from: 'operator',
        text: p?.text || '',
        img: p?.img || '',
        meta: Object.assign({}, (p?.meta || null), (p?.id ? { id: String(p.id) } : null)),
        id: p?.id
      });

      await appendAudit({
        operatorId: op,
        threadId,
        profileNick,
        userId,
        direction: 'out',
        text: msg.text,
        img: msg.img,
        ts: msg.ts,
        meta: msg.meta || null
      });

      emitToUser(userId, 'chat:message', {
        threadId,
        from: 'operator',
        text: msg.text,
        img: msg.img,
        ts: msg.ts,
        meta: msg.meta || null,
        profileNick
      });

      // let operator UI refresh
      emitToOperator(op, 'chat:syncThread', { threadId, messages: (await getThread(threadId))?.messages || [], userMeta: (await getThread(threadId))?.userMeta || {}, profileNick });
      await sendOperatorThreads(op);
    }catch(e){}
  });

  socket.on('chat:systemMessage', async (p) => {
    // trigger / poke / favorite like messages
    try{
      const threadId = safeStr(p?.threadId).trim();
      const userId = lower(p?.userId);
      const profileNick = safeStr(p?.profileNick).trim();
      if(!threadId || !userId || !profileNick) return;

      // Prevent "beragadt / vibráló" poke: if the same thread already got a poke recently,
      // ignore duplicates (clients sometimes resend on reconnect).
      const msgType = String(p?.meta?.type || '').toLowerCase();
      if(msgType === 'poke'){
        const t0 = await getThread(threadId);
        const msgs0 = Array.isArray(t0?.messages) ? t0.messages : [];
        const lastPoke = [...msgs0].reverse().find(m => String(m?.meta?.type||'').toLowerCase() === 'poke');
        if(lastPoke && (now() - (lastPoke.ts||0)) < 2*60*1000){
          return;
        }
      }

      const op = await ensureAssignedServer(threadId);
      const msg = await persistMessage({
        threadId,
        userId,
        profileNick,
        operatorId: op || '',
        from: 'operator',
        text: p?.text || '',
        img: p?.img || '',
        meta: Object.assign({}, (p?.meta || null), (p?.id ? { id: String(p.id) } : null)),
        id: p?.id
      });

      await appendAudit({
        operatorId: op || '',
        threadId,
        profileNick,
        userId,
        direction: 'out',
        text: msg.text,
        img: msg.img,
        ts: msg.ts,
        meta: msg.meta || null
      });

      emitToUser(userId, 'chat:message', {
        threadId,
        from: 'operator',
        text: msg.text,
        img: msg.img,
        ts: msg.ts,
        meta: msg.meta || null,
        profileNick
      });

      if(op){
        await sendOperatorThreads(op);
      }
    }catch(e){}
  });

  socket.on('internal:history', async () => {
    if(!(socket.data.role === 'admin' || socket.data.role === 'supervisor')) return;
    const ic = await loadInternalChat();
    socket.emit('internal:history', { messages: (ic.messages||[]).slice(-500) });
  });

  socket.on('internal:send', async (p) => {
    if(!(socket.data.role === 'admin' || socket.data.role === 'supervisor')) return;
    const text = clampStr(p?.text || '', 2000);
    const img = p?.img ? String(p.img) : '';
    if(!text && !img) return;
    const msg = { id: nanoid(10), from: socket.data.id || socket.data.email || 'staff', text, img, ts: now() };
    const ic = await loadInternalChat();
    ic.messages = Array.isArray(ic.messages) ? ic.messages : [];
    ic.messages.push(msg);
    if(ic.messages.length > 2000) ic.messages = ic.messages.slice(-2000);
    await saveInternalChat(ic);
    for(const s of socketsByStaff){
      try{ s.emit('internal:message', msg); }catch(e){}
    }
  });

  socket.on('admin:banOperator', async (p) => {
    if(socket.data.role !== 'admin' && socket.data.role !== 'supervisor') return;
    const operatorId = lower(p?.operatorId);
    const duration = safeStr(p?.duration).trim();
    if(!operatorId) return;
    const bans = await loadBans();
    bans.operators = bans.operators || {};
    if(duration === 'permanent'){
      bans.operators[operatorId] = { permanent: true, until: null, by: socket.data.email || socket.data.id || '', ts: now() };
    } else if(duration === '24h'){
      bans.operators[operatorId] = { permanent: false, until: now() + 24*60*60*1000, by: socket.data.email || socket.data.id || '', ts: now() };
    } else {
      bans.operators[operatorId] = { permanent: false, until: now() + 60*60*1000, by: socket.data.email || socket.data.id || '', ts: now() };
    }
    await saveBans(bans);

    // Kick + unassign
    emitToOperator(operatorId, 'operator:banned', { operatorId });
    await unassignFromOperator(operatorId, 'banned');
    await flushQueue();
  });

  socket.on('disconnect', () => {
    try{
      if(socket.data.role === 'user'){
        const userId = socket.data.userId;
        if(userId) delSock(socketsByUser, userId, socket);
      } else if(socket.data.role === 'operator'){
        const op = socket.data.email;
        if(op) delSock(socketsByOperator, op, socket);
      } else if(socket.data.role === 'admin' || socket.data.role === 'supervisor'){
        socketsByStaff.delete(socket);
      }
    }catch(e){}
  });
});

httpServer.listen(PORT, () => {
  console.log(`Titkosvagy backend listening on :${PORT}`);
});
