// „Моите 365 добри дела“ – сървърна част на Vercel.
// Пази поръчките, отзивите, промените от админ панела и качените снимки в базата Upstash Redis
// (Vercel → Storage). Сайтът и admin.html говорят с адреса /api/data.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const env = process.env;
const pick = re => { const k = Object.keys(env).find(k => re.test(k) && env[k]); return k ? env[k] : ''; };
const R_URL = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || pick(/_REST_API_URL$|REDIS_REST_URL$/);
const R_TOKEN = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || pick(/_REST_API_TOKEN$|REDIS_REST_TOKEN$/);

// Потребители на админ панела (паролите – само като отпечатък SHA-256 от „365dd:потребител:парола“).
// Нова парола, сменена от панела, се пази в базата и е с предимство.
const USERS = {
  arman: { name: 'Арман', hash: 'd7af2a4dd35077a1b86a432a2b6cca83216b27956d8426143822e1a5e4a12746' },
  valentin: { name: 'Валентин', hash: 'a8d6c3d0cc94062ed3534c649380a5796336fe04ad1945122a25ce3ffdd92058' },
  admin: { name: 'Администратор', hash: '6a299e316bf487e54d7c002d8b359a1cdf7153e27b40ff34442628f328b91871' }
};
const STATUSES = ['Нова', 'Потвърдена', 'Изпратена', 'Платена', 'Отказана'];
const TOKEN_HOURS = 24 * 7;

// ---------- база данни ----------
async function redis(...cmd) {
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
async function hashAll(key) {
  const flat = (await redis('HGETALL', key)) || [], out = [];
  for (let i = 0; i < flat.length; i += 2) { try { out.push([flat[i], JSON.parse(flat[i + 1])]); } catch { } }
  return out;
}
const hget = async (key, f) => { const v = await redis('HGET', key, String(f)); return v ? JSON.parse(v) : null; };
const hset = (key, f, obj) => redis('HSET', key, String(f), JSON.stringify(obj));

// ---------- помощни ----------
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex');
const str = (v, max = 1000) => String(v == null ? '' : v).slice(0, max);
let secretCache = env.CMS_SECRET || '';
async function secret() {
  if (secretCache) return secretCache;
  await redis('SET', 'secret', randomBytes(32).toString('hex'), 'NX');
  return (secretCache = await redis('GET', 'secret'));
}
const sign = async s => createHmac('sha256', await secret()).update(s).digest('base64url');
async function makeToken(user) { const body = user + '.' + (Date.now() + TOKEN_HOURS * 3600e3); return body + '.' + await sign(body); }
async function checkToken(token) {
  const p = String(token || '').split('.');
  if (p.length !== 3 || !USERS[p[0]] || Number(p[1]) < Date.now()) return null;
  const a = Buffer.from(await sign(p[0] + '.' + p[1])), b = Buffer.from(p[2]);
  return a.length === b.length && timingSafeEqual(a, b) ? p[0] : null;
}
const userHash = async u => (await redis('GET', 'pass:' + u)) || USERS[u].hash;
const sumOf = o => Number(String(o['Обща сума'] || '').replace(/[^\d,.]/g, ' ').trim().split(' ')[0].replace(',', '.')) || 0;
// Поръчки „като №13“ – данните от формата не си съвпадат. Показват се в червено в админ панела
// и в имейла до Арман, с бележка какво да провери. Махат се с „✓ Проверих“ (o.checked).
const PRICE = 14.8;
function orderIssues(o) {
  const out = [], n = Number(o['Брой']) || 0;
  const unit = Number(String(o['Цена за брой'] || '').replace(/[^\d,.]/g, '').replace(',', '.')) || PRICE;
  const wishes = Object.keys(o).filter(k => k.startsWith('Пожелание') && String(o[k]).trim());
  if (/поправено/.test(o['Обща сума'] || '')) out.push('Сумата е поправена на ръка (формата я беше изчислила грешно). При потвърждението кажи на клиента точната сума: ' + String(o['Обща сума']).split(' + ')[0] + ' + доставка.');
  else if (n && Math.abs(sumOf(o) - n * unit) > 0.01) out.push('Сумата не отговаря на броя книги: ' + n + ' бр. × ' + unit.toFixed(2).replace('.', ',') + ' € = ' + (n * unit).toFixed(2).replace('.', ',') + ' €, а във формата пише ' + (o['Обща сума'] || '—') + '. Уточни с клиента колко книги иска и каква е сумата.');
  if (/пожелание/i.test(o['Автограф'] || '') && !wishes.length) out.push('Избрано е „С лично пожелание“, но текстът на пожеланието липсва' + (o['Бележка'] ? ' – вероятно е написан в „Бележка от клиента“' : '') + '. Обади се и уточни какво да пише' + (n > 1 ? ' във всяка от ' + n + '-те книги' : '') + ' и на чие име.');
  return out;
}

// ---------- имейли: пращат се от сървъра (не зависят от браузъра/блокерите на клиента) ----------
const MAIL_TO = 'armanonnik@gmail.com', MAIL_CC = 'vv134350@gmail.com', SITE = 'https://moite365dobridela.com';
function cleanMail(m) {
  if (!m || typeof m !== 'object') return null;
  const out = {};
  Object.keys(m).slice(0, 60).forEach(k => {
    if (/^_(webhook|next|url|blacklist|captcha|cc)$/i.test(k)) return;   // получателите и пренасочванията се определят тук, не от браузъра
    out[str(k, 80)] = str(m[k], 4000);
  });
  out._cc = MAIL_CC; out._captcha = 'false'; if (!out._template) out._template = 'table';
  return out;
}
// FormSubmit е зад Cloudflare и спира заявките от сървъри (403 „Just a moment…“), а понякога и от телефони.
// Затова от сървъра се праща през Resend (resend.com) – включва се сам, щом във Vercel има RESEND_API_KEY.
// Докато го няма, имейлът тръгва от браузъра на клиента (FormSubmit) и браузърът докладва дали е успял (mailstatus).
const RESEND = env.RESEND_API_KEY || '';
const MAIL_FROM = env.MAIL_FROM || 'Моите 365 добри дела <porachki@moite365dobridela.com>';
const SERVER_MAIL = !!RESEND;
const textOf = m => Object.keys(m).filter(k => k[0] !== '_' && k !== 'email').map(k => k + ': ' + m[k]).join('\n');
async function resend(payload) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 20000);
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + RESEND, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, info: r.ok ? '' : str(j.message || ('HTTP ' + r.status), 200) };
  } catch (e) { return { ok: false, info: e.name === 'AbortError' ? 'няма отговор от Resend' : str(e.message, 200) }; }
  finally { clearTimeout(timer); }
}
async function sendMail(m) {
  const t0 = Date.now();
  if (!SERVER_MAIL) return { ok: false, ms: 0, info: 'имейлите от сървъра още не са настроени (липсва RESEND_API_KEY във Vercel)' };
  const main = await resend({ from: MAIL_FROM, to: [MAIL_TO], cc: [MAIL_CC], reply_to: /@/.test(m._replyto || '') ? m._replyto : undefined, subject: m._subject || 'Съобщение от сайта', text: textOf(m) });
  let auto = { ok: true };
  if (main.ok && m._autoresponse && /@/.test(m.email || '')) {
    const subj = /^Отказ/.test(m._subject || '') ? 'Получихме отказа ти – Моите 365 добри дела' : 'Получихме поръчката ти – Моите 365 добри дела';
    auto = await resend({ from: MAIL_FROM, to: [m.email], reply_to: MAIL_TO, subject: subj, text: m._autoresponse });
  }
  return { ok: main.ok, ms: Date.now() - t0, info: main.ok ? (auto.ok ? '' : 'писмото до клиента не тръгна: ' + auto.info) : main.info };
}
// Vercel: работата продължава и след като отговорът е върнат на клиента (той не чака бавния имейл)
const later = p => { try { const c = globalThis[Symbol.for('@vercel/request-context')]?.get?.(); if (c && c.waitUntil) { c.waitUntil(p); return true; } } catch { } return false; };
async function mailAndMark(key, id, m) {
  const r = await sendMail(m);
  try { const rec = await hget(key, id); if (rec) { rec.mail = r.ok ? 'ok' : 'грешка: ' + r.info; rec.mailMs = r.ms; await hset(key, id, rec); } } catch { }
  return r;
}
async function queueMail(key, id, m) { if (!m || !SERVER_MAIL) return; const p = mailAndMark(key, id, m); if (!later(p)) await p; }

function send(res, code, obj, cache) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache || 'no-store');
  res.end(JSON.stringify(obj));
}
async function body(req) {
  let d = req.body;
  if (d === undefined) { const chunks = []; for await (const c of req) chunks.push(c); d = Buffer.concat(chunks).toString('utf8'); }
  if (Buffer.isBuffer(d)) d = d.toString('utf8');
  if (typeof d === 'string') d = d ? JSON.parse(d) : {};
  return d || {};
}

// ---------- четене (сайтът) ----------
async function get(req, res) {
  const action = req.query && req.query.action, img = req.query && req.query.img;
  if (img) {
    const b64 = /^[a-z0-9]+$/.test(img) ? await redis('GET', 'img:' + img) : null;
    if (!b64) { res.statusCode = 404; return res.end(); }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.end(Buffer.from(b64, 'base64'));
  }
  if (action === 'content') {
    const content = {};
    (await hashAll('content')).forEach(([k, c]) => { content[k] = { v: c.v, o: c.o }; });
    return send(res, 200, { content }, 'public, s-maxage=10, stale-while-revalidate=60');
  }
  // брояч + одобрени отзиви
  let books = 0;
  (await hashAll('orders')).forEach(([, o]) => { if (o.status !== 'Отказана' && !o.test) books += Number(o['Брой']) || 0; });
  const reviews = (await hashAll('reviews')).map(([, r]) => r).filter(r => r.approved)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map(r => ({ date: r.date, name: r.name, stars: r.stars, text: r.text, photo: r.photo || '' }));
  return send(res, 200, { books, reviews }, 'public, s-maxage=20, stale-while-revalidate=60');
}

// ---------- запис ----------
async function post(req, res) {
  const d = await body(req);

  if (d.type === 'order') {
    if (d._gotcha) return send(res, 200, { ok: true });
    const o = {};
    Object.keys(d).slice(0, 40).forEach(k => { if (k !== 'type' && k[0] !== '_') o[str(k, 60)] = str(d[k]); });
    if (!o['Име'] || !o['Телефон']) return send(res, 400, { ok: false, error: 'Липсват данни.' });
    o.id = await redis('INCR', 'orders:seq');
    o.date = new Date().toISOString();
    o.status = 'Нова'; o.tracking = ''; o.note = '';
    o.sum = sumOf(o);
    o.mail = 'изпраща се';
    await hset('orders', o.id, o);
    const m = cleanMail(d._mail), iss = orderIssues(o);
    if (m && iss.length) {   // поръчка с несъответствия – Арман да я види веднага
      m._subject = '⚠ ПРОВЕРИ ПРЕДИ ИЗПРАЩАНЕ – ' + (m._subject || 'Нова поръчка');
      const top = { '⚠ ВНИМАНИЕ': iss.join('\n\n') }; Object.keys(m).forEach(k => { top[k] = m[k]; }); await queueMail('orders', o.id, top);
    } else await queueMail('orders', o.id, m);
    return send(res, 200, { ok: true, id: o.id, serverMail: SERVER_MAIL });
  }

  if (d.type === 'review') {
    const photo = str(d.photo, 70000);
    const r = {
      id: await redis('INCR', 'reviews:seq'), date: new Date().toISOString(), name: str(d.name, 40),
      stars: Math.min(5, Math.max(1, Number(d.stars) || 5)), text: str(d.text, 600), email: str(d.email, 120),
      photo: photo.startsWith('data:image/') ? photo : '', approved: false
    };
    if (!r.name || r.text.length < 5) return send(res, 400, { ok: false });
    r.mail = 'изпраща се';
    await hset('reviews', r.id, r);
    await queueMail('reviews', r.id, cleanMail(d._mail));
    return send(res, 200, { ok: true, id: r.id, serverMail: SERVER_MAIL });
  }

  // браузърът на клиента докладва дали е успял да прати имейла (докато имейлите не се пращат от сървъра)
  if (d.type === 'mailstatus') {
    const key = { orders: 'orders', reviews: 'reviews', withdrawals: 'withdrawals' }[d.kind];
    if (!key) return send(res, 400, { ok: false });
    const rec = await hget(key, d.id);
    if (rec && rec.mail === 'изпраща се') {   // само първият доклад се приема
      rec.mail = d.ok ? 'ok' : 'грешка: ' + (str(d.info, 160) || 'браузърът на клиента не успя да прати имейла (FormSubmit)');
      rec.mailMs = Number(d.ms) || 0; rec.mailBy = 'браузър';
      await hset(key, rec.id, rec);
    }
    return send(res, 200, { ok: true });
  }

  // отказ от договора (чл. 52а ЗЗП) – записва се с дата и час на подаване
  if (d.type === 'withdrawal') {
    if (d._gotcha) return send(res, 200, { ok: true });
    const w = {
      id: await redis('INCR', 'withdrawals:seq'), date: new Date().toISOString(),
      name: str(d.name, 80), email: str(d.email, 120), phone: str(d.phone, 40),
      order: str(d.order, 120), books: str(d.books, 10), reason: str(d.reason, 1000), done: false, note: ''
    };
    if (!w.name || !w.email || !w.order) return send(res, 400, { ok: false, error: 'Липсват данни.' });
    const wm = cleanMail(d._mail);
    if (wm) { wm._subject = 'Отказ от договора О-' + w.id + ' – ' + w.name; wm['Номер на отказа'] = 'О-' + w.id; wm['Подаден на'] = new Date(w.date).toLocaleString('bg-BG', { timeZone: 'Europe/Sofia' }); if (wm._autoresponse) wm._autoresponse = wm._autoresponse.replace('Номер на отказа: —', 'Номер на отказа: О-' + w.id); }
    w.mail = 'изпраща се';
    await hset('withdrawals', w.id, w);
    await queueMail('withdrawals', w.id, wm);
    return send(res, 200, { ok: true, id: w.id, date: w.date, serverMail: SERVER_MAIL });
  }

  if (d.type === 'login') {
    const user = str(d.user, 30).toLowerCase().trim();
    const ok = USERS[user] && (await userHash(user)) === sha('365dd:' + user + ':' + str(d.pass, 200));
    if (!ok) { await new Promise(r => setTimeout(r, 800)); return send(res, 200, { ok: false, error: 'Грешно име или парола.' }); }
    return send(res, 200, { ok: true, token: await makeToken(user), name: USERS[user].name });
  }

  // всичко отдолу е само за влезли потребители
  const user = await checkToken(d.token);
  if (!user) return send(res, 200, { ok: false, error: 'auth' });
  const by = USERS[user].name;

  switch (d.type) {
    case 'save': {
      for (const [k, c] of Object.entries(d.changes || {})) {
        if (c === null) await redis('HDEL', 'content', str(k, 80));
        else await hset('content', str(k, 80), { v: str(c.v, 20000), o: str(c.o, 20000), t: new Date().toISOString(), by });
      }
      return send(res, 200, { ok: true });
    }
    case 'upload': {
      // снимката се пази в базата и се сервира от /api/data?img=… (кешира се от Vercel за година)
      const data = String(d.data || '').replace(/[^A-Za-z0-9+/=]/g, '');
      if (data.length < 100 || data.length > 4e6) return send(res, 200, { ok: false, error: 'Снимката е твърде голяма или повредена.' });
      const id = Date.now().toString(36) + randomBytes(4).toString('hex');
      await redis('SET', 'img:' + id, data);
      return send(res, 200, { ok: true, url: '/api/data?img=' + id });
    }
    case 'orders': {
      const orders = (await hashAll('orders')).map(([, o]) => ({ ...o, issues: orderIssues(o) })).sort((a, b) => b.id - a.id);
      return send(res, 200, { ok: true, orders, statuses: STATUSES });
    }
    case 'orderUpdate': {
      const o = await hget('orders', d.id); if (!o) return send(res, 200, { ok: false, error: 'Няма такава поръчка.' });
      if (d.status !== undefined && STATUSES.includes(d.status)) o.status = d.status;
      if (d.tracking !== undefined) o.tracking = str(d.tracking, 80);
      if (d.note !== undefined) o.note = str(d.note, 2000);
      if (d.checked !== undefined) o.checked = !!d.checked;   // „✓ Проверих“ – маха червеното
      if (d.sum !== undefined) {   // поправка на сумата (напр. при грешно изчислена от формата)
        const n = Math.round(Number(String(d.sum).replace(',', '.')) * 100) / 100;
        if (n >= 0 && n < 100000) { o.sum = n; o['Обща сума'] = n.toFixed(2).replace('.', ',') + ' € + доставка (поправено)'; }
      }
      o.changed = new Date().toISOString(); o.changedBy = by;
      await hset('orders', o.id, o);
      return send(res, 200, { ok: true, order: { ...o, issues: orderIssues(o) } });
    }
    case 'orderDelete': {
      await redis('HDEL', 'orders', String(d.id));
      return send(res, 200, { ok: true });
    }
    case 'reviews': {
      const reviews = (await hashAll('reviews')).map(([, r]) => r).sort((a, b) => b.id - a.id);
      return send(res, 200, { ok: true, reviews });
    }
    case 'reviewUpdate': {
      const r = await hget('reviews', d.id); if (!r) return send(res, 200, { ok: false, error: 'Няма такъв отзив.' });
      r.approved = !!d.approved;
      await hset('reviews', r.id, r);
      return send(res, 200, { ok: true });
    }
    case 'reviewDelete': {
      await redis('HDEL', 'reviews', String(d.id));
      return send(res, 200, { ok: true });
    }
    case 'withdrawals': {
      const list = (await hashAll('withdrawals')).map(([, w]) => w).sort((a, b) => b.id - a.id);
      return send(res, 200, { ok: true, withdrawals: list });
    }
    case 'withdrawalUpdate': {
      const w = await hget('withdrawals', d.id); if (!w) return send(res, 200, { ok: false, error: 'Няма такъв отказ.' });
      if (d.done !== undefined) w.done = !!d.done;
      if (d.note !== undefined) w.note = str(d.note, 2000);
      w.changed = new Date().toISOString(); w.changedBy = by;
      await hset('withdrawals', w.id, w);
      return send(res, 200, { ok: true, withdrawal: w });
    }
    case 'orderMail': {   // изпраща наново писмото за поръчка (до Арман + копие) – от записаните данни
      const o = await hget('orders', d.id); if (!o) return send(res, 200, { ok: false, error: 'Няма такава поръчка.' });
      const skip = new Set(['id', 'date', 'status', 'tracking', 'note', 'sum', 'mail', 'mailMs', 'mailBy', 'changed', 'changedBy', 'test', 'checked', 'issues']);
      const m = { _subject: 'Нова поръчка – ' + (o['Име'] || '') + ' ' + (o['Фамилия'] || '') + ' (' + (o['Брой'] || 1) + ' бр.) – изпратено повторно', _replyto: o['Имейл'] || '',
        'Номер на поръчката': '№ ' + o.id, 'Дата на поръчката': new Date(o.date).toLocaleString('bg-BG', { timeZone: 'Europe/Sofia' }) };
      Object.keys(o).forEach(k => { if (!skip.has(k)) m[k] = String(o[k]); });
      const r = await sendMail(cleanMail(m));
      if (r.ok) { o.mail = 'ok'; o.mailMs = r.ms; o.mailBy = 'повторно от ' + by; await hset('orders', o.id, o); }
      return send(res, 200, { ok: true, sent: r.ok, info: r.info });
    }
    case 'mailtest': {   // проверка от админ панела: праща едно пробно писмо и казва дали е тръгнало и за колко време
      const r = await sendMail(cleanMail({ _subject: 'Проверка на имейлите от админ панела (' + by + ')', 'Съобщение': 'Това е пробно писмо от бутона „Провери имейлите“ в админ панела. Ако го виждаш – писмата за поръчки работят.', _template: 'table' }));
      return send(res, 200, { ok: true, sent: r.ok, ms: r.ms, info: r.info, serverMail: SERVER_MAIL });
    }
    case 'password': {
      if ((await userHash(user)) !== sha('365dd:' + user + ':' + str(d.old, 200))) return send(res, 200, { ok: false, error: 'Старата парола не е вярна.' });
      if (str(d.new, 200).length < 6) return send(res, 200, { ok: false, error: 'Новата парола трябва да е поне 6 знака.' });
      await redis('SET', 'pass:' + user, sha('365dd:' + user + ':' + str(d.new, 200)));
      return send(res, 200, { ok: true });
    }
  }
  return send(res, 400, { ok: false, error: 'Непозната заявка.' });
}

export default async function handler(req, res) {
  try {
    // проверка на връзките (без тайни данни): /api/data?action=ping
    if (req.query && req.query.action === 'ping') {
      let db = 'няма';
      if (R_URL && R_TOKEN) { try { db = (await redis('PING')) === 'PONG' ? 'ok' : 'грешка'; } catch (e) { db = 'грешка: ' + e.message; } }
      return send(res, 200, { db });
    }
    if (!R_URL || !R_TOKEN) return send(res, 500, { ok: false, error: 'Базата данни не е свързана (Vercel → Storage → Upstash).' });
    if (req.method === 'GET') return await get(req, res);
    if (req.method === 'POST') return await post(req, res);
    return send(res, 405, { ok: false });
  } catch (e) {
    return send(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
}
