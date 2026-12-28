// EL OJO DE DIOS - Backend sencillo, solo librería estándar de Node.js.
// Ejecutar: node server.js   (variables: PORT, DATA_DIR, ADMIN_TOKEN)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const AUTH_RATE_LIMIT = parseInt(process.env.AUTH_RATE_LIMIT || '30', 10); // por IP / 15 min
const BODY_CAP = 22 * 1024 * 1024;
const CAPS = { photo: 5 * 1024 * 1024, avatar: 5 * 1024 * 1024, story: 5 * 1024 * 1024, video: 15 * 1024 * 1024, frame: 600 * 1024 };
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

// Las estrellas son solo una etiqueta del regalo, ligada a un pago real por
// PayPal fuera de la app: no son saldo ni moneda dentro de la app.
const GIFTS = [
  { id: 'rosa', name: 'Rosa', emoji: '🌹', amountMxn: 10, stars: 1 },
  { id: 'estrella', name: 'Estrella', emoji: '⭐', amountMxn: 25, stars: 5 },
  { id: 'corazon', name: 'Corazón', emoji: '❤️', amountMxn: 50, stars: 10 },
  { id: 'corona', name: 'Corona', emoji: '👑', amountMxn: 100, stars: 25 },
  { id: 'diamante', name: 'Diamante', emoji: '💎', amountMxn: 250, stars: 60 },
  { id: 'cohete', name: 'Cohete', emoji: '🚀', amountMxn: 500, stars: 120 },
  { id: 'estrellas10', name: '10 Estrellas', emoji: '⭐', amountMxn: 20, stars: 10 },
  { id: 'estrellas50', name: '50 Estrellas', emoji: '⭐', amountMxn: 90, stars: 50 },
  { id: 'estrellas100', name: '100 Estrellas', emoji: '⭐', amountMxn: 170, stars: 100 },
  { id: 'estrellas500', name: '500 Estrellas', emoji: '⭐', amountMxn: 800, stars: 500 },
  // Intención de regalo sin monto: la tarjeta la compra quien regala, por su
  // cuenta y fuera de la app. Nunca se acepta ni se guarda ningún código.
  { id: 'tarjeta-play', name: 'Tarjeta Google Play', emoji: '🎴', amountMxn: 0, stars: 0 },
];
const TARJETA_PLAY_WARNING = 'Compra tú mismo una tarjeta Google Play oficial, por tu cuenta y fuera de la app. ' +
  'Si decides compartir el código, hazlo solo en privado, por mensaje directo, con una persona de confianza. ' +
  'Los códigos son como dinero en efectivo: las estafas piden códigos, así que nunca lo publiques ni lo pongas en esta app. ' +
  'Nadie del equipo te va a pedir un código jamás.';

const RULES = [
  'Respeta a todas las personas. Nada de insultos, amenazas ni acoso.',
  'Prohibido publicar contenido ilegal, violento o sexual con menores. Se reporta a las autoridades.',
  'No publiques datos personales de otras personas (teléfono, dirección, contraseñas).',
  'Nunca compartas tu contraseña. Nadie del equipo te la va a pedir.',
  'Los mensajes privados NO tienen cifrado de extremo a extremo: trátalos como una carta, no como un secreto absoluto.',
  'Los regalos se pagan fuera de la app, directo al PayPal de la persona. La app no toca ese dinero.',
  'Las estrellas son solo una etiqueta del regalo, ligada a un pago real por PayPal: no son saldo, dinero ni moneda dentro de la app. Las estrellas pendientes se muestran aparte, hasta que quien recibe el regalo confirma el pago.',
  'Tarjetas Google Play: compra solo tarjetas oficiales, por tu cuenta y fuera de la app. Un código es como dinero en efectivo: compártelo solo en privado, por mensaje directo, con una persona de confianza; nunca lo publiques ni lo pongas en la app. Las estafas piden códigos y nadie del equipo te va a pedir uno jamás.',
  'Si alguien te molesta, bloquéalo y repórtalo. Puedes borrar tu cuenta y tus datos cuando quieras.',
  'Las cuentas que rompan estas reglas pueden ser desactivadas.',
];
const RULES_NOTE = 'Reglas simples para cuidarnos entre todos. Los mensajes privados no tienen cifrado de extremo a extremo.';

// ---------- Base de datos en archivo JSON (escritura atómica) ----------
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
function emptyDb() {
  return { users: {}, sessions: {}, posts: [], stories: [], friends: [], friendRequests: [], messages: [], notifications: [], reports: [], blocks: [], lives: [], gifts: [] };
}
let db = emptyDb();
let giftsNeedMigration = false; // base de datos anterior a la lista global de regalos
try {
  if (fs.existsSync(DB_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    giftsNeedMigration = !Array.isArray(parsed.gifts);
    db = Object.assign(emptyDb(), parsed);
  }
} catch (e) {
  console.error('Base de datos dañada, se respalda y se empieza de nuevo:', e.message);
  try { fs.renameSync(DB_FILE, DB_FILE + '.danada-' + Date.now()); } catch (_) {}
  db = emptyDb();
}
function save() {
  const tmp = DB_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE); // atómico en el mismo disco
}

// ---------- Utilidades ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const err = (status, msg) => { throw new HttpError(status, msg); };
const nowIso = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function str(v, max, campo, requerido) {
  if (v === undefined || v === null) { if (requerido) err(400, `Falta ${campo}.`); return ''; }
  if (typeof v !== 'string') err(400, `${campo} no es válido.`);
  const t = v.trim();
  if (requerido && !t) err(400, `Falta ${campo}.`);
  if (t.length > max) err(400, `${campo} es demasiado largo (máximo ${max} caracteres).`);
  return t;
}
function hashPassword(password, salt) { return crypto.scryptSync(password, salt, 64).toString('hex'); }
function checkPassword(user, password) {
  if (typeof password !== 'string' || !password) return false;
  const a = Buffer.from(hashPassword(password, user.salt), 'hex');
  const b = Buffer.from(user.passwordHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function newSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[sha256(token)] = { username, expiresAt: Date.now() + SESSION_MS };
  return token;
}
function authUser(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) err(401, 'Inicia sesión para continuar.');
  const s = db.sessions[sha256(m[1].trim())];
  if (!s || s.expiresAt < Date.now()) { if (s) { delete db.sessions[sha256(m[1].trim())]; save(); } err(401, 'Tu sesión venció. Inicia sesión otra vez.'); }
  const user = db.users[s.username];
  if (!user) err(401, 'Tu sesión ya no es válida. Inicia sesión otra vez.');
  if (user.disabled) err(403, 'Tu cuenta está desactivada.');
  return user;
}
function isAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const given = String(req.headers['x-admin-token'] || '');
  const a = Buffer.from(sha256(given)); const b = Buffer.from(sha256(ADMIN_TOKEN));
  return crypto.timingSafeEqual(a, b);
}

// ---------- Relaciones y visibilidad ----------
const pairKey = (a, b) => [a, b].sort().join('|');
const areFriends = (a, b) => a !== b && db.friends.includes(pairKey(a, b));
const isBlocked = (a, b) => db.blocks.some((x) => (x.from === a && x.to === b) || (x.from === b && x.to === a));
function friendStatus(viewer, target) {
  if (viewer === target) return 'self';
  if (areFriends(viewer, target)) return 'friends';
  if (db.friendRequests.some((r) => r.from === target && r.to === viewer)) return 'incoming';
  if (db.friendRequests.some((r) => r.from === viewer && r.to === target)) return 'outgoing';
  return 'none';
}
function canSee(viewer, authorName) {
  if (viewer === authorName) return true;
  const author = db.users[authorName];
  if (!author || author.disabled) return false;
  if (isBlocked(viewer, authorName)) return false;
  if (author.privateAccount && !areFriends(viewer, authorName)) return false;
  return true;
}
function notify(username, type, text, fromUsername) {
  if (!username || username === fromUsername || !db.users[username]) return;
  db.notifications.push({ id: uid(), username, type, text, createdAt: nowIso(), read: false, fromUsername: fromUsername || null });
  if (db.notifications.length > 20000) db.notifications = db.notifications.slice(-10000);
}

// ---------- Regalos y estrellas ----------
// Migración: bases anteriores no tenían db.gifts; se reconstruye desde los
// regalos guardados en cada transmisión, conservando id y estado.
if (!Array.isArray(db.gifts)) { db.gifts = []; giftsNeedMigration = true; }
if (giftsNeedMigration) {
  for (const live of db.lives || []) {
    for (const g of live.gifts || []) {
      const def = GIFTS.find((x) => x.id === g.giftId) || {};
      db.gifts.push({
        id: g.id || uid(), giftId: g.giftId, name: g.name || def.name || g.giftId,
        emoji: g.emoji || def.emoji || '🎁', amountMxn: g.amountMxn != null ? g.amountMxn : (def.amountMxn || 0),
        stars: g.stars != null ? g.stars : (def.stars || 0),
        fromUsername: g.fromUsername, toUsername: live.hostUsername,
        context: 'live:' + live.id, createdAt: g.createdAt || nowIso(),
        status: g.status || 'pendiente_confirmar_paypal',
      });
    }
  }
}
// Totales de estrellas recibidas. Confirmadas y pendientes van por separado:
// no hay saldo ni moneda dentro de la app, solo la etiqueta del regalo.
function estrellasDe(username) {
  let estrellasConfirmadas = 0, estrellasPendientes = 0;
  for (const g of db.gifts) {
    if (g.toUsername !== username) continue;
    const stars = Number(g.stars) || 0;
    if (g.status === 'confirmado_paypal') estrellasConfirmadas += stars;
    else if (g.status === 'pendiente_confirmar_paypal') estrellasPendientes += stars;
  }
  return { estrellasConfirmadas, estrellasPendientes };
}
// Nunca se acepta ni se guarda un código de tarjeta en la app.
function rejectCardCode(body) {
  if (['code', 'codigo', 'código'].some((k) => Object.prototype.hasOwnProperty.call(body, k))) {
    err(400, 'No pongas códigos de tarjeta en la app.');
  }
}
// Crea el regalo global y avisa a quien lo recibe. Devuelve { gift, paypalLink, message }.
function createGift(user, recipient, giftDef, context) {
  const isTarjeta = giftDef.id === 'tarjeta-play';
  if (!isTarjeta && !recipient.paypalUser) {
    err(400, `${recipient.displayName} todavía no puso su usuario de PayPal, así que no se le puede enviar este regalo.`);
  }
  const gift = {
    id: uid(), giftId: giftDef.id, name: giftDef.name, emoji: giftDef.emoji,
    amountMxn: giftDef.amountMxn, stars: giftDef.stars,
    fromUsername: user.username, toUsername: recipient.username,
    context, createdAt: nowIso(),
    status: isTarjeta ? 'pendiente_tarjeta_play' : 'pendiente_confirmar_paypal',
  };
  db.gifts.push(gift);
  if (isTarjeta) {
    // El aviso nunca lleva ningún código: la app no los acepta ni los guarda.
    notify(recipient.username, 'gift',
      `${user.displayName} quiere regalarte una 🎴 Tarjeta Google Play. Si te comparte un código, será solo en privado y por mensaje directo; nunca compartas códigos en público y nadie del equipo te va a pedir uno.`,
      user.username);
    return { gift, paypalLink: null, message: TARJETA_PLAY_WARNING };
  }
  notify(recipient.username, 'gift',
    `${user.displayName} te envió un regalo: ${giftDef.emoji} ${giftDef.name} ($${giftDef.amountMxn} MXN por PayPal, ${giftDef.stars} estrellas). Queda pendiente hasta que confirmes el pago.`,
    user.username);
  return {
    gift,
    paypalLink: `https://www.paypal.me/${recipient.paypalUser}/${giftDef.amountMxn}MXN`,
    message: `Abre el enlace para pagar $${giftDef.amountMxn} MXN directo al PayPal de ${recipient.displayName}. El regalo y sus ${giftDef.stars} estrellas quedan pendientes hasta que ${recipient.displayName} confirme el pago.`,
  };
}

// ---------- Serialización ----------
function serializeUser(u, viewer) {
  const self = viewer === u.username;
  const friend = areFriends(viewer, u.username);
  const masked = u.privateAccount && !self && !friend; // cuenta privada: solo datos básicos
  const friendsCount = db.friends.filter((p) => p.split('|').includes(u.username)).length;
  return {
    username: u.username,
    displayName: u.displayName,
    bio: masked ? '' : (u.bio || ''),
    avatarUrl: u.avatarFile ? '/media/' + u.avatarFile : null,
    paypalUser: masked ? '' : (u.paypalUser || ''),
    privateAccount: !!u.privateAccount,
    createdAt: u.createdAt,
    followers: friendsCount,
    friendsCount,
    postsCount: db.posts.filter((p) => p.authorUsername === u.username).length,
    ...estrellasDe(u.username),
    isFriend: friend,
    friendStatus: friendStatus(viewer, u.username),
  };
}
function authorMini(username) {
  const u = db.users[username];
  if (!u) return { username, displayName: username, avatarUrl: null, paypalUser: '', estrellasConfirmadas: 0, estrellasPendientes: 0 };
  return {
    username: u.username, displayName: u.displayName,
    avatarUrl: u.avatarFile ? '/media/' + u.avatarFile : null, paypalUser: u.paypalUser || '',
    ...estrellasDe(u.username),
  };
}
function serializePost(p, viewer) {
  return {
    id: p.id, type: p.type, caption: p.caption,
    mediaUrl: p.mediaFile ? '/media/' + p.mediaFile : null,
    createdAt: p.createdAt, author: authorMini(p.authorUsername),
    likes: p.likes.length, likedByMe: p.likes.includes(viewer), commentsCount: p.comments.length,
  };
}
const serializeComment = (c) => ({ id: c.id, text: c.text, createdAt: c.createdAt, author: authorMini(c.authorUsername) });
const serializeStory = (s) => ({ id: s.id, caption: s.caption, mediaUrl: '/media/' + s.mediaFile, createdAt: s.createdAt, expiresAt: s.expiresAt, author: authorMini(s.authorUsername) });
function serializeLive(l) {
  const cutoff = Date.now() - 45000;
  const viewers = Object.values(l.viewers || {}).filter((t) => t > cutoff).length;
  return {
    id: l.id, title: l.title, host: authorMini(l.hostUsername), startedAt: l.startedAt,
    active: !!l.active, viewers,
    frameUrl: l.frameFile ? '/media/' + l.frameFile + '?t=' + (l.frameUpdatedAt || 0) : null,
  };
}

// ---------- Subidas base64 con detección de tipo real ----------
function sniff(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: 'photo', ext: 'jpg', mime: 'image/jpeg' };
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { kind: 'photo', ext: 'png', mime: 'image/png' };
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return { kind: 'video', ext: 'mp4', mime: 'video/mp4' };
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { kind: 'video', ext: 'webm', mime: 'video/webm' };
  return null;
}
function decodeUpload(dataBase64, capBytes, kinds, mensajeTipo) {
  if (typeof dataBase64 !== 'string' || !dataBase64) err(400, 'Falta el archivo.');
  let b64 = dataBase64.trim();
  const comma = b64.indexOf(',');
  if (b64.startsWith('data:') && comma >= 0) b64 = b64.slice(comma + 1);
  if (b64.length > Math.ceil(capBytes * 4 / 3) + 1024) err(413, 'El archivo es demasiado grande.');
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) err(400, 'El archivo no es válido.');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) err(400, 'El archivo está vacío.');
  if (buf.length > capBytes) err(413, 'El archivo es demasiado grande.');
  const info = sniff(buf);
  const okKind = info && (kinds.includes('jpeg') ? info.ext === 'jpg' : kinds.includes(info.kind));
  if (!okKind) err(400, mensajeTipo);
  return { buf, info };
}
function saveUpload(buf, ext, prefix) {
  const name = (prefix || '') + uid() + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return name;
}
function deleteFile(name) {
  if (!name) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(name))); } catch (_) {}
}

// ---------- Límite de peticiones (rate limiting en memoria) ----------
const rateBuckets = new Map();
function rateLimit(key, limit, windowMs) {
  const t = Date.now();
  let arr = (rateBuckets.get(key) || []).filter((x) => t - x < windowMs);
  if (arr.length >= limit) { rateBuckets.set(key, arr); err(429, 'Demasiados intentos. Espera un poco y vuelve a intentar.'); }
  arr.push(t); rateBuckets.set(key, arr);
  if (rateBuckets.size > 10000) rateBuckets.clear();
}
function clientIp(req) {
  if (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'desconocida';
}

// ---------- Manejadores de la API ----------
function validatePaypal(v) {
  const p = str(v, 30, 'El usuario de PayPal');
  if (p && !/^[A-Za-z0-9]{1,30}$/.test(p)) err(400, 'El usuario de PayPal solo puede tener letras y números (sin @ ni espacios).');
  return p;
}

const handlers = {
  register(req, res, body) {
    const username = str(body.username, 20, 'El nombre de usuario', true).toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) err(400, 'El nombre de usuario debe tener de 3 a 20 caracteres: solo letras minúsculas, números y guión bajo.');
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < 8) err(400, 'La contraseña debe tener al menos 8 caracteres.');
    if (password.length > 200) err(400, 'La contraseña es demasiado larga.');
    const displayName = str(body.displayName, 40, 'El nombre') || username;
    if (db.users[username]) err(409, 'Ese nombre de usuario ya está ocupado. Prueba con otro.');
    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      username, displayName, bio: '', avatarFile: null, paypalUser: '', privateAccount: false,
      createdAt: nowIso(), salt, passwordHash: hashPassword(password, salt), disabled: false,
    };
    db.users[username] = user;
    const token = newSession(username);
    save();
    sendJson(res, 201, { token, user: serializeUser(user, username) });
  },
  login(req, res, body) {
    const username = str(body.username, 20, 'El nombre de usuario', true).toLowerCase();
    const user = db.users[username];
    if (!user || !checkPassword(user, body.password)) err(401, 'Usuario o contraseña incorrectos.');
    if (user.disabled) err(403, 'Tu cuenta está desactivada.');
    const token = newSession(username);
    save();
    sendJson(res, 200, { token, user: serializeUser(user, username) });
  },
  logout(req, res, body, user) {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (m) delete db.sessions[sha256(m[1].trim())];
    save();
    sendJson(res, 200, { ok: true });
  },
  me(req, res, body, user) { sendJson(res, 200, { user: serializeUser(user, user.username) }); },
  updateMe(req, res, body, user) {
    if (body.displayName !== undefined) user.displayName = str(body.displayName, 40, 'El nombre', true);
    if (body.bio !== undefined) user.bio = str(body.bio, 160, 'La descripción');
    if (body.paypalUser !== undefined) user.paypalUser = validatePaypal(body.paypalUser);
    if (body.privateAccount !== undefined) {
      if (typeof body.privateAccount !== 'boolean') err(400, 'El ajuste de cuenta privada no es válido.');
      user.privateAccount = body.privateAccount;
    }
    save();
    sendJson(res, 200, { user: serializeUser(user, user.username) });
  },
  avatar(req, res, body, user) {
    const { buf, info } = decodeUpload(body.dataBase64, CAPS.avatar, ['photo'], 'La foto de perfil debe ser una imagen JPG o PNG.');
    const name = saveUpload(buf, info.ext);
    deleteFile(user.avatarFile);
    user.avatarFile = name;
    save();
    sendJson(res, 200, { user: serializeUser(user, user.username) });
  },
  deleteMe(req, res, body, user) {
    if (!checkPassword(user, body.password)) err(401, 'La contraseña no es correcta.');
    const name = user.username;
    deleteFile(user.avatarFile);
    for (const p of db.posts) if (p.authorUsername === name) deleteFile(p.mediaFile);
    db.posts = db.posts.filter((p) => p.authorUsername !== name);
    for (const p of db.posts) { p.likes = p.likes.filter((x) => x !== name); p.comments = p.comments.filter((c) => c.authorUsername !== name); }
    for (const s of db.stories) if (s.authorUsername === name) deleteFile(s.mediaFile);
    db.stories = db.stories.filter((s) => s.authorUsername !== name);
    db.messages = db.messages.filter((m) => m.from !== name && m.to !== name);
    db.friends = db.friends.filter((p) => !p.split('|').includes(name));
    db.friendRequests = db.friendRequests.filter((r) => r.from !== name && r.to !== name);
    db.blocks = db.blocks.filter((b) => b.from !== name && b.to !== name);
    db.notifications = db.notifications.filter((n) => n.username !== name && n.fromUsername !== name);
    db.reports = db.reports.filter((r) => r.reporter !== name);
    db.gifts = db.gifts.filter((g) => g.fromUsername !== name && g.toUsername !== name);
    for (const l of db.lives) {
      if (l.hostUsername === name) deleteFile(l.frameFile);
      l.comments = l.comments.filter((c) => c.authorUsername !== name);
      l.gifts = l.gifts.filter((g) => g.fromUsername !== name);
      delete l.viewers[name];
    }
    db.lives = db.lives.filter((l) => l.hostUsername !== name);
    for (const k of Object.keys(db.sessions)) if (db.sessions[k].username === name) delete db.sessions[k];
    delete db.users[name];
    save();
    sendJson(res, 200, { ok: true });
  },
  exportMe(req, res, body, user) {
    const name = user.username;
    sendJson(res, 200, {
      user: serializeUser(user, name),
      posts: db.posts.filter((p) => p.authorUsername === name).map((p) => serializePost(p, name)),
      stories: db.stories.filter((s) => s.authorUsername === name).map(serializeStory),
      messages: db.messages.filter((m) => m.from === name || m.to === name),
      friends: db.friends.filter((p) => p.split('|').includes(name)).map((p) => p.split('|').find((x) => x !== name)),
      notifications: db.notifications.filter((n) => n.username === name),
      gifts: db.gifts.filter((g) => g.fromUsername === name || g.toUsername === name),
      blocks: db.blocks.filter((b) => b.from === name).map((b) => b.to),
    });
  },
  feed(req, res, body, user) {
    const me = user.username;
    const t = Date.now();
    const posts = db.posts
      .filter((p) => canSee(me, p.authorUsername))
      .map((p) => {
        const ageHours = Math.max(0, (t - Date.parse(p.createdAt)) / 3600000);
        const score = 100 / (1 + ageHours) + p.likes.length * 5 + p.comments.length * 3 +
          (p.authorUsername === me || areFriends(me, p.authorUsername) ? 20 : 0);
        return { p, score };
      })
      .sort((a, b) => b.score - a.score || Date.parse(b.p.createdAt) - Date.parse(a.p.createdAt))
      .slice(0, 100)
      .map((x) => serializePost(x.p, me));
    sendJson(res, 200, { posts });
  },
  createPost(req, res, body, user) {
    const type = body.type;
    if (!['video', 'photo', 'text'].includes(type)) err(400, 'El tipo de publicación no es válido.');
    const caption = str(body.caption, 300, 'El texto de la publicación');
    if (type === 'text' && !caption) err(400, 'Escribe algo para publicar.');
    let mediaFile = null;
    if (type === 'photo') {
      const { buf, info } = decodeUpload(body.dataBase64, CAPS.photo, ['photo'], 'La foto debe ser una imagen JPG o PNG.');
      mediaFile = saveUpload(buf, info.ext);
    } else if (type === 'video') {
      const { buf, info } = decodeUpload(body.dataBase64, CAPS.video, ['video'], 'El video debe ser MP4 o WebM.');
      mediaFile = saveUpload(buf, info.ext);
    }
    const post = { id: uid(), type, caption, mediaFile, createdAt: nowIso(), authorUsername: user.username, likes: [], comments: [] };
    db.posts.push(post);
    save();
    sendJson(res, 201, { post: serializePost(post, user.username) });
  },
  deletePost(req, res, body, user, params) {
    const i = db.posts.findIndex((p) => p.id === params.id);
    if (i < 0) err(404, 'La publicación no existe.');
    if (db.posts[i].authorUsername !== user.username && !isAdmin(req)) err(403, 'Solo puedes borrar tus propias publicaciones.');
    deleteFile(db.posts[i].mediaFile);
    db.posts.splice(i, 1);
    save();
    sendJson(res, 200, { ok: true });
  },
  likePost(req, res, body, user, params) {
    const p = db.posts.find((x) => x.id === params.id);
    if (!p || !canSee(user.username, p.authorUsername)) err(404, 'La publicación no existe.');
    const i = p.likes.indexOf(user.username);
    if (i >= 0) p.likes.splice(i, 1);
    else { p.likes.push(user.username); notify(p.authorUsername, 'like', `${user.displayName} le dio me gusta a tu publicación.`, user.username); }
    save();
    sendJson(res, 200, { post: serializePost(p, user.username) });
  },
  listComments(req, res, body, user, params) {
    const p = db.posts.find((x) => x.id === params.id);
    if (!p || !canSee(user.username, p.authorUsername)) err(404, 'La publicación no existe.');
    sendJson(res, 200, { comments: p.comments.map(serializeComment) });
  },
  addComment(req, res, body, user, params) {
    const p = db.posts.find((x) => x.id === params.id);
    if (!p || !canSee(user.username, p.authorUsername)) err(404, 'La publicación no existe.');
    const text = str(body.text, 300, 'El comentario', true);
    const comment = { id: uid(), text, createdAt: nowIso(), authorUsername: user.username };
    p.comments.push(comment);
    notify(p.authorUsername, 'comment', `${user.displayName} comentó tu publicación.`, user.username);
    save();
    sendJson(res, 201, { comment: serializeComment(comment) });
  },
  listStories(req, res, body, user) {
    const t = Date.now();
    const before = db.stories.length;
    db.stories = db.stories.filter((s) => Date.parse(s.expiresAt) > t);
    if (db.stories.length !== before) save();
    const stories = db.stories
      .filter((s) => canSee(user.username, s.authorUsername))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(serializeStory);
    sendJson(res, 200, { stories });
  },
  createStory(req, res, body, user) {
    const caption = str(body.caption, 300, 'El texto de la historia');
    const { buf, info } = decodeUpload(body.dataBase64, CAPS.story, ['photo'], 'La historia debe ser una imagen JPG o PNG.');
    const story = {
      id: uid(), caption, mediaFile: saveUpload(buf, info.ext), createdAt: nowIso(),
      expiresAt: new Date(Date.now() + 24 * 3600000).toISOString(), authorUsername: user.username,
    };
    db.stories.push(story);
    save();
    sendJson(res, 201, { story: serializeStory(story) });
  },
  searchUsers(req, res, body, user, params, query) {
    const q = (query.get('q') || '').trim().toLowerCase().slice(0, 60);
    const users = Object.values(db.users)
      .filter((u) => u.username !== user.username && !u.disabled && !isBlocked(user.username, u.username))
      .filter((u) => !q || u.username.includes(q) || u.displayName.toLowerCase().includes(q))
      .slice(0, 50)
      .map((u) => serializeUser(u, user.username));
    sendJson(res, 200, { users });
  },
  profile(req, res, body, user, params) {
    const target = db.users[String(params.username).toLowerCase()];
    if (!target || target.disabled || isBlocked(user.username, target.username)) err(404, 'Ese usuario no existe.');
    const visible = canSee(user.username, target.username);
    const posts = visible
      ? db.posts.filter((p) => p.authorUsername === target.username)
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .map((p) => serializePost(p, user.username))
      : [];
    sendJson(res, 200, { user: serializeUser(target, user.username), posts });
  },
  friendRequest(req, res, body, user) {
    const targetName = str(body.username, 20, 'El usuario', true).toLowerCase();
    if (targetName === user.username) err(400, 'No puedes enviarte una solicitud a ti mismo.');
    const target = db.users[targetName];
    if (!target || target.disabled || isBlocked(user.username, targetName)) err(404, 'Ese usuario no existe.');
    if (areFriends(user.username, targetName)) return sendJson(res, 200, { ok: true, status: 'friends' });
    const reverse = db.friendRequests.findIndex((r) => r.from === targetName && r.to === user.username);
    if (reverse >= 0) {
      db.friendRequests.splice(reverse, 1);
      db.friends.push(pairKey(user.username, targetName));
      notify(targetName, 'friend_accept', `${user.displayName} aceptó tu solicitud de amistad.`, user.username);
      save();
      return sendJson(res, 200, { ok: true, status: 'friends' });
    }
    if (!db.friendRequests.some((r) => r.from === user.username && r.to === targetName)) {
      db.friendRequests.push({ from: user.username, to: targetName, createdAt: nowIso() });
      notify(targetName, 'friend_request', `${user.displayName} te envió una solicitud de amistad.`, user.username);
      save();
    }
    sendJson(res, 200, { ok: true, status: 'outgoing' });
  },
  listFriends(req, res, body, user) {
    const me = user.username;
    const toUsers = (names) => names.filter((n) => db.users[n] && !db.users[n].disabled).map((n) => serializeUser(db.users[n], me));
    sendJson(res, 200, {
      friends: toUsers(db.friends.filter((p) => p.split('|').includes(me)).map((p) => p.split('|').find((x) => x !== me))),
      incoming: toUsers(db.friendRequests.filter((r) => r.to === me).map((r) => r.from)),
      outgoing: toUsers(db.friendRequests.filter((r) => r.from === me).map((r) => r.to)),
    });
  },
  friendRespond(req, res, body, user) {
    const targetName = str(body.username, 20, 'El usuario', true).toLowerCase();
    if (typeof body.accept !== 'boolean') err(400, 'Falta indicar si aceptas o no.');
    const i = db.friendRequests.findIndex((r) => r.from === targetName && r.to === user.username);
    if (i < 0) err(404, 'No tienes una solicitud de esa persona.');
    db.friendRequests.splice(i, 1);
    if (body.accept) {
      if (!areFriends(user.username, targetName)) db.friends.push(pairKey(user.username, targetName));
      notify(targetName, 'friend_accept', `${user.displayName} aceptó tu solicitud de amistad.`, user.username);
    }
    save();
    sendJson(res, 200, { ok: true, status: body.accept ? 'friends' : 'none' });
  },
  conversations(req, res, body, user) {
    const me = user.username;
    const byOther = new Map();
    for (const m of db.messages) {
      if (m.from !== me && m.to !== me) continue;
      const other = m.from === me ? m.to : m.from;
      if (!db.users[other]) continue;
      let c = byOther.get(other) || { user: serializeUser(db.users[other], me), lastText: '', lastAt: '', unread: 0 };
      if (m.createdAt >= c.lastAt) { c.lastText = m.text; c.lastAt = m.createdAt; }
      if (m.to === me && !m.read) c.unread++;
      byOther.set(other, c);
    }
    const conversations = [...byOther.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
    sendJson(res, 200, { conversations });
  },
  listMessages(req, res, body, user, params) {
    const other = String(params.username).toLowerCase();
    if (!areFriends(user.username, other)) err(403, 'Solo puedes mensajear con tus amigos.');
    let changed = false;
    const messages = db.messages
      .filter((m) => (m.from === user.username && m.to === other) || (m.from === other && m.to === user.username))
      .map((m) => {
        if (m.to === user.username && !m.read) { m.read = true; changed = true; }
        return { id: m.id, from: m.from, to: m.to, text: m.text, createdAt: m.createdAt };
      });
    if (changed) save();
    sendJson(res, 200, { messages });
  },
  sendMessage(req, res, body, user, params) {
    const other = String(params.username).toLowerCase();
    if (!areFriends(user.username, other)) err(403, 'Solo puedes mensajear con tus amigos.');
    if (!db.users[other] || db.users[other].disabled) err(404, 'Ese usuario no existe.');
    const text = str(body.text, 1000, 'El mensaje', true);
    const message = { id: uid(), from: user.username, to: other, text, createdAt: nowIso(), read: false };
    db.messages.push(message);
    notify(other, 'message', `${user.displayName} te envió un mensaje.`, user.username);
    save();
    sendJson(res, 201, { message: { id: message.id, from: message.from, to: message.to, text: message.text, createdAt: message.createdAt } });
  },
  notifications(req, res, body, user) {
    const notifications = db.notifications
      .filter((n) => n.username === user.username)
      .slice(-100).reverse()
      .map((n) => ({ id: n.id, type: n.type, text: n.text, createdAt: n.createdAt, read: n.read, fromUsername: n.fromUsername }));
    sendJson(res, 200, { notifications });
  },
  notificationsRead(req, res, body, user) {
    for (const n of db.notifications) if (n.username === user.username) n.read = true;
    save();
    sendJson(res, 200, { ok: true });
  },
  report(req, res, body, user) {
    if (!['post', 'user', 'live'].includes(body.targetType)) err(400, 'El tipo de reporte no es válido.');
    const targetId = str(body.targetId, 100, 'Lo que reportas', true);
    const reason = str(body.reason, 500, 'El motivo');
    db.reports.push({ id: uid(), reporter: user.username, targetType: body.targetType, targetId, reason, createdAt: nowIso() });
    save();
    sendJson(res, 201, { ok: true });
  },
  block(req, res, body, user) {
    const targetName = str(body.username, 20, 'El usuario', true).toLowerCase();
    if (targetName === user.username) err(400, 'No puedes bloquearte a ti mismo.');
    if (!db.users[targetName]) err(404, 'Ese usuario no existe.');
    if (!db.blocks.some((b) => b.from === user.username && b.to === targetName)) {
      db.blocks.push({ from: user.username, to: targetName, createdAt: nowIso() });
    }
    db.friends = db.friends.filter((p) => p !== pairKey(user.username, targetName));
    db.friendRequests = db.friendRequests.filter((r) =>
      !((r.from === user.username && r.to === targetName) || (r.from === targetName && r.to === user.username)));
    save();
    sendJson(res, 200, { ok: true });
  },
  unblock(req, res, body, user) {
    const targetName = str(body.username, 20, 'El usuario', true).toLowerCase();
    db.blocks = db.blocks.filter((b) => !(b.from === user.username && b.to === targetName));
    save();
    sendJson(res, 200, { ok: true });
  },
  listBlocks(req, res, body, user) {
    const users = db.blocks.filter((b) => b.from === user.username && db.users[b.to])
      .map((b) => serializeUser(db.users[b.to], user.username));
    sendJson(res, 200, { users });
  },
};

// ---------- Transmisiones en vivo y regalos ----------
function findLive(id) {
  const live = db.lives.find((l) => l.id === id);
  if (!live) err(404, 'La transmisión no existe.');
  return live;
}
function visibleLive(user, live) {
  if (live.hostUsername !== user.username && !canSee(user.username, live.hostUsername)) err(404, 'La transmisión no existe.');
}
Object.assign(handlers, {
  gifts(req, res) { sendJson(res, 200, { gifts: GIFTS }); },
  sendGift(req, res, body, user) {
    rejectCardCode(body);
    const toUsername = str(body.toUsername, 20, 'La persona que recibe el regalo', true).toLowerCase();
    if (toUsername === user.username) err(400, 'No puedes enviarte un regalo a ti mismo.');
    const recipient = db.users[toUsername];
    if (!recipient || recipient.disabled || !canSee(user.username, toUsername)) err(404, 'Ese usuario no existe.');
    const giftDef = GIFTS.find((g) => g.id === body.giftId);
    if (!giftDef) err(400, 'Ese regalo no existe.');
    const context = str(body.context, 100, 'El contexto') || 'directo';
    const result = createGift(user, recipient, giftDef, context);
    save();
    sendJson(res, 201, result);
  },
  receivedGifts(req, res, body, user) {
    const gifts = db.gifts
      .map((g, i) => ({ g, i }))
      .filter((x) => x.g.toUsername === user.username)
      .sort((a, b) => Date.parse(b.g.createdAt) - Date.parse(a.g.createdAt) || b.i - a.i)
      .map((x) => x.g);
    sendJson(res, 200, { gifts, ...estrellasDe(user.username) });
  },
  confirmGift(req, res, body, user, params) {
    rejectCardCode(body);
    const gift = db.gifts.find((g) => g.id === params.id);
    if (!gift) err(404, 'Ese regalo no existe.');
    if (gift.toUsername !== user.username) err(403, 'Solo la persona que recibió el regalo puede confirmarlo.');
    if (gift.status !== 'confirmado_paypal' && gift.status !== 'confirmado_tarjeta_play') {
      gift.status = gift.giftId === 'tarjeta-play' ? 'confirmado_tarjeta_play' : 'confirmado_paypal';
    }
    // El mismo regalo en la transmisión queda con el mismo estado.
    for (const live of db.lives) {
      const entry = (live.gifts || []).find((g) => g.id === gift.id);
      if (entry) entry.status = gift.status;
    }
    save();
    sendJson(res, 200, { ok: true, gift, ...estrellasDe(user.username) });
  },
  createLive(req, res, body, user) {
    const title = str(body.title, 80, 'El título', true);
    for (const l of db.lives) if (l.hostUsername === user.username && l.active) l.active = false;
    const live = {
      id: uid(), title, hostUsername: user.username, startedAt: nowIso(), active: true,
      frameFile: null, frameUpdatedAt: 0, viewers: {}, comments: [], gifts: [],
    };
    db.lives.push(live);
    save();
    sendJson(res, 201, { live: serializeLive(live) });
  },
  listLives(req, res, body, user) {
    const lives = db.lives
      .filter((l) => l.active && canSee(user.username, l.hostUsername))
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .map(serializeLive);
    sendJson(res, 200, { lives });
  },
  liveDetail(req, res, body, user, params) {
    const live = findLive(params.id);
    visibleLive(user, live);
    sendJson(res, 200, {
      live: serializeLive(live),
      comments: live.comments.slice(-100).map(serializeComment),
      gifts: live.gifts.map((g) => {
        const def = GIFTS.find((x) => x.id === g.giftId) || {};
        return {
          id: g.id, giftId: g.giftId, name: g.name, emoji: g.emoji || def.emoji || '🎁',
          amountMxn: g.amountMxn, stars: g.stars != null ? g.stars : (def.stars || 0),
          createdAt: g.createdAt, fromUsername: g.fromUsername,
          toUsername: g.toUsername || live.hostUsername, context: g.context || ('live:' + live.id),
          status: g.status,
        };
      }),
    });
  },
  endLive(req, res, body, user, params) {
    const live = findLive(params.id);
    if (live.hostUsername !== user.username && !isAdmin(req)) err(403, 'Solo quien transmite puede terminarla.');
    live.active = false;
    save();
    sendJson(res, 200, { ok: true });
  },
  liveFrame(req, res, body, user, params) {
    const live = findLive(params.id);
    if (live.hostUsername !== user.username) err(403, 'Solo quien transmite puede enviar imagen.');
    if (!live.active) err(400, 'La transmisión ya terminó.');
    const { buf } = decodeUpload(body.dataBase64, CAPS.frame, ['jpeg'], 'La imagen en vivo debe ser JPG.');
    if (!live.frameFile) live.frameFile = 'live_' + live.id + '.jpg';
    fs.writeFileSync(path.join(UPLOAD_DIR, live.frameFile), buf);
    live.frameUpdatedAt = Date.now();
    save();
    sendJson(res, 200, { ok: true });
  },
  liveComment(req, res, body, user, params) {
    const live = findLive(params.id);
    visibleLive(user, live);
    if (!live.active) err(400, 'La transmisión ya terminó.');
    const text = str(body.text, 300, 'El comentario', true);
    const comment = { id: uid(), text, createdAt: nowIso(), authorUsername: user.username };
    live.comments.push(comment);
    save();
    sendJson(res, 201, { comment: serializeComment(comment) });
  },
  liveHeartbeat(req, res, body, user, params) {
    const live = findLive(params.id);
    visibleLive(user, live);
    live.viewers[user.username] = Date.now();
    save();
    sendJson(res, 200, { viewers: serializeLive(live).viewers });
  },
  liveGift(req, res, body, user, params) {
    rejectCardCode(body);
    const live = findLive(params.id);
    visibleLive(user, live);
    if (!live.active) err(400, 'La transmisión ya terminó.');
    if (live.hostUsername === user.username) err(400, 'No puedes enviarte un regalo a ti mismo.');
    const giftDef = GIFTS.find((g) => g.id === body.giftId);
    if (!giftDef) err(400, 'Ese regalo no existe.');
    const host = db.users[live.hostUsername];
    if (!host) err(404, 'La transmisión no existe.');
    // La tarjeta Google Play no necesita PayPal; los demás regalos sí, y el
    // aviso es claro si quien transmite todavía no lo puso.
    if (giftDef.id !== 'tarjeta-play' && !host.paypalUser) {
      err(400, 'Quien transmite todavía no puso su usuario de PayPal, así que no se le puede enviar el regalo.');
    }
    const result = createGift(user, host, giftDef, 'live:' + live.id);
    // La transmisión guarda su copia con el mismo id y estado que el global.
    live.gifts.push({ ...result.gift });
    save();
    sendJson(res, 201, result);
  },
  adminDeletePost(req, res, body, user, params) {
    const i = db.posts.findIndex((p) => p.id === params.id);
    if (i < 0) err(404, 'La publicación no existe.');
    deleteFile(db.posts[i].mediaFile);
    db.posts.splice(i, 1);
    save();
    sendJson(res, 200, { ok: true });
  },
  adminDisable(req, res, body, user, params) {
    const target = db.users[String(params.username).toLowerCase()];
    if (!target) err(404, 'Ese usuario no existe.');
    if (typeof body.disabled !== 'boolean') err(400, 'Falta indicar si se desactiva o se activa.');
    target.disabled = body.disabled;
    if (body.disabled) {
      for (const k of Object.keys(db.sessions)) if (db.sessions[k].username === target.username) delete db.sessions[k];
      for (const l of db.lives) if (l.hostUsername === target.username) l.active = false;
    }
    save();
    sendJson(res, 200, { ok: true });
  },
  adminReports(req, res) {
    sendJson(res, 200, { reports: db.reports.slice(-200).reverse() });
  },
});

// ---------- Servir archivos subidos (con Range para video) ----------
const MIME = { jpg: 'image/jpeg', png: 'image/png', mp4: 'video/mp4', webm: 'video/webm' };
function serveMedia(req, res, filename) {
  const base = path.basename(filename);
  if (base !== filename || !/^[A-Za-z0-9._-]+$/.test(base) || base.includes('..')) err(404, 'Archivo no encontrado.');
  const ext = base.split('.').pop().toLowerCase();
  if (!MIME[ext]) err(404, 'Archivo no encontrado.');
  const file = path.join(UPLOAD_DIR, base);
  let stat;
  try { stat = fs.statSync(file); } catch (_) { err(404, 'Archivo no encontrado.'); }
  const headers = {
    'Content-Type': MIME[ext],
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=3600',
    'Accept-Ranges': 'bytes',
  };
  const range = req.headers.range;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : 0;
    let end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (!m[1] && m[2]) { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1; }
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(file).pipe(res);
}

// ---------- Rutas ----------
const ROUTES = [
  ['GET', /^\/$/, 'public', (req, res) => sendJson(res, 200, { ok: true, app: 'EL OJO DE DIOS', version: '1.0' })],
  ['GET', /^\/api\/rules$/, 'public', (req, res) => sendJson(res, 200, { rules: RULES, note: RULES_NOTE })],
  ['GET', /^\/api\/gifts$/, 'public', handlers.gifts],
  ['POST', /^\/api\/gifts\/send$/, 'user', handlers.sendGift],
  ['GET', /^\/api\/gifts\/received$/, 'user', handlers.receivedGifts],
  ['POST', /^\/api\/gifts\/(?<id>[^/]+)\/confirm$/, 'user', handlers.confirmGift],
  ['POST', /^\/api\/register$/, 'auth', handlers.register],
  ['POST', /^\/api\/login$/, 'auth', handlers.login],
  ['POST', /^\/api\/logout$/, 'user', handlers.logout],
  ['GET', /^\/api\/me$/, 'user', handlers.me],
  ['PUT', /^\/api\/me$/, 'user', handlers.updateMe],
  ['POST', /^\/api\/me\/avatar$/, 'user', handlers.avatar],
  ['DELETE', /^\/api\/me$/, 'user', handlers.deleteMe],
  ['GET', /^\/api\/me\/export$/, 'user', handlers.exportMe],
  ['GET', /^\/api\/feed$/, 'user', handlers.feed],
  ['POST', /^\/api\/posts$/, 'user', handlers.createPost],
  ['DELETE', /^\/api\/posts\/(?<id>[^/]+)$/, 'user', handlers.deletePost],
  ['POST', /^\/api\/posts\/(?<id>[^/]+)\/like$/, 'user', handlers.likePost],
  ['GET', /^\/api\/posts\/(?<id>[^/]+)\/comments$/, 'user', handlers.listComments],
  ['POST', /^\/api\/posts\/(?<id>[^/]+)\/comments$/, 'user', handlers.addComment],
  ['GET', /^\/api\/stories$/, 'user', handlers.listStories],
  ['POST', /^\/api\/stories$/, 'user', handlers.createStory],
  ['GET', /^\/api\/users$/, 'user', handlers.searchUsers],
  ['GET', /^\/api\/users\/(?<username>[^/]+)$/, 'user', handlers.profile],
  ['POST', /^\/api\/friends\/request$/, 'user', handlers.friendRequest],
  ['GET', /^\/api\/friends$/, 'user', handlers.listFriends],
  ['POST', /^\/api\/friends\/respond$/, 'user', handlers.friendRespond],
  ['GET', /^\/api\/conversations$/, 'user', handlers.conversations],
  ['GET', /^\/api\/messages\/(?<username>[^/]+)$/, 'user', handlers.listMessages],
  ['POST', /^\/api\/messages\/(?<username>[^/]+)$/, 'user', handlers.sendMessage],
  ['GET', /^\/api\/notifications$/, 'user', handlers.notifications],
  ['POST', /^\/api\/notifications\/read$/, 'user', handlers.notificationsRead],
  ['POST', /^\/api\/report$/, 'user', handlers.report],
  ['POST', /^\/api\/block$/, 'user', handlers.block],
  ['POST', /^\/api\/unblock$/, 'user', handlers.unblock],
  ['GET', /^\/api\/blocks$/, 'user', handlers.listBlocks],
  ['POST', /^\/api\/live$/, 'user', handlers.createLive],
  ['GET', /^\/api\/live$/, 'user', handlers.listLives],
  ['GET', /^\/api\/live\/(?<id>[^/]+)$/, 'user', handlers.liveDetail],
  ['POST', /^\/api\/live\/(?<id>[^/]+)\/end$/, 'user', handlers.endLive],
  ['POST', /^\/api\/live\/(?<id>[^/]+)\/frame$/, 'user', handlers.liveFrame],
  ['POST', /^\/api\/live\/(?<id>[^/]+)\/comments$/, 'user', handlers.liveComment],
  ['POST', /^\/api\/live\/(?<id>[^/]+)\/heartbeat$/, 'user', handlers.liveHeartbeat],
  ['POST', /^\/api\/live\/(?<id>[^/]+)\/gift$/, 'user', handlers.liveGift],
  ['DELETE', /^\/api\/admin\/posts\/(?<id>[^/]+)$/, 'admin', handlers.adminDeletePost],
  ['POST', /^\/api\/admin\/users\/(?<username>[^/]+)\/disable$/, 'admin', handlers.adminDisable],
  ['GET', /^\/api\/admin\/reports$/, 'admin', handlers.adminReports],
];

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_CAP) { reject(new HttpError(413, 'Lo que enviaste es demasiado grande.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new HttpError(400, 'Los datos enviados no son válidos.')); }
    });
    req.on('error', () => reject(new HttpError(400, 'No se pudo leer lo que enviaste.')));
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-admin-token, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    const ip = clientIp(req);
    if (pathname.startsWith('/api/')) rateLimit('general:' + ip, 900, 60000);

    if (req.method === 'GET' && pathname.startsWith('/media/')) {
      let name;
      try { name = decodeURIComponent(pathname.slice('/media/'.length)); } catch (_) { err(404, 'Archivo no encontrado.'); }
      return serveMedia(req, res, name);
    }
    for (const [method, pattern, kind, fn] of ROUTES) {
      if (method !== req.method) continue;
      const m = pattern.exec(pathname);
      if (!m) continue;
      const params = {};
      for (const [k, v] of Object.entries(m.groups || {})) {
        try { params[k] = decodeURIComponent(v); } catch (_) { params[k] = v; }
      }
      if (kind === 'auth') rateLimit('auth:' + ip, AUTH_RATE_LIMIT, 15 * 60000);
      let user = null;
      if (kind === 'user') user = authUser(req);
      if (kind === 'admin' && !isAdmin(req)) err(403, 'No tienes permiso de administrador.');
      const body = ['POST', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req) : {};
      if (body === null || typeof body !== 'object' || Array.isArray(body)) err(400, 'Los datos enviados no son válidos.');
      return fn(req, res, body, user, params, url.searchParams);
    }
    err(404, 'Esa ruta no existe.');
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
    console.error(e);
    return sendJson(res, 500, { error: 'Algo salió mal en el servidor. Intenta otra vez.' });
  }
});

server.listen(PORT, () => console.log(`EL OJO DE DIOS escuchando en el puerto ${PORT} (datos en ${DATA_DIR})`));
