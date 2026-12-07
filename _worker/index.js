// Cloudflare Worker for scoreqc.com. Static pages are served from the assets binding;
// this script only handles:
//   POST /api/register   – candidate registration form (/preapplication/) → saved to D1, emailed to staff
//   POST /api/enquiry    – contact page enquiry form (/contact/)           → saved to D1, emailed to staff
//   /admin/...           – password-protected staff page to view, export and delete both
// Bindings (wrangler.jsonc): ASSETS, DB (D1). Secret: ADMIN_PASSWORD.
// Email alerts (vars NOTIFY_TO and MAIL_FROM in wrangler.jsonc) go out through either:
//   - Resend: add the secret RESEND_API_KEY (scoreqc.com must be a verified domain in Resend), or
//   - Cloudflare Email Sending: a send_email binding named EMAIL (Workers Paid plan).
// Without either, submissions are still saved and shown on the staff page.

const FIELDS = [
  // [key, label, required, max length]
  ['course_title', 'Course Title', true, 120],
  ['twi_id', 'TWI Candidate ID', false, 40],
  ['seminar_date', 'Seminar Date', true, 10],
  ['exam_date', 'Date of Examination', true, 10],
  ['full_name', 'Full Name', true, 120],
  ['dob', 'Date of Birth', true, 10],
  ['age', 'Age', true, 3],
  ['email', 'Email', false, 160],
  ['phone', 'Contact Number', true, 20],
  ['alt_phone', 'Alternate Contact Number', false, 20],
  ['perm_address', 'Permanent Address', true, 600],
  ['perm_pin', 'Permanent Pin Code', true, 6],
  ['comm_address', 'Communication Address', false, 600],
  ['comm_pin', 'Communication Pin Code', false, 6],
  ['qualification', 'Course Completed', true, 120],
  ['completion_date', 'Date of Completion', true, 10],
  ['ndt_certification', 'NDT Certification', false, 15],
  ['company', 'Company Name', false, 160],
  ['designation', 'Designation', false, 120],
  ['exp_from', 'Experience From', false, 10],
  ['exp_to', 'Experience To', false, 10],
];
const DATE_KEYS = ['seminar_date', 'exam_date', 'dob', 'completion_date', 'exp_from', 'exp_to'];

const ENQ_FIELDS = [
  ['name', 'Full Name', true, 120],
  ['phone', 'Phone', true, 20],
  ['email', 'Email', false, 160],
  ['interest', 'Interested In', false, 80],
  ['message', 'Message', false, 3000],
];

const KINDS = {
  reg: {
    table: 'registrations', idx: 'reg', fields: FIELDS, base: '/admin', title: 'Registrations', one: 'registration', many: 'registrations',
    search: ['full_name', 'email', 'phone', 'course_title'], summary: r => [r.full_name, r.course_title, r.phone],
  },
  enq: {
    table: 'enquiries', idx: 'enq', fields: ENQ_FIELDS, base: '/admin/enquiries', title: 'Enquiries', one: 'enquiry', many: 'enquiries',
    search: ['name', 'email', 'phone', 'interest', 'message'], summary: r => [r.name, r.interest, r.phone],
  },
};
for (const k of Object.values(KINDS)) {
  k.keys = k.fields.map(f => f[0]);
  k.label = Object.fromEntries(k.fields.map(f => [f[0], f[1]]));
}

const RATE_LIMIT = 5, RATE_WINDOW = 600;          // submissions per IP per form per 10 minutes
const LOGIN_LIMIT = 8, LOGIN_WINDOW = 900;        // failed staff logins per IP per 15 minutes
const SESSION_HOURS = 8;

const SCHEMA = [
  ...Object.values(KINDS).flatMap(k => [
    `CREATE TABLE IF NOT EXISTS ${k.table} (id INTEGER PRIMARY KEY AUTOINCREMENT, ${k.keys.map(c => c + ' TEXT').join(', ')}, ip TEXT, submitted_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_${k.idx}_submitted ON ${k.table} (submitted_at)`,
    `CREATE INDEX IF NOT EXISTS idx_${k.idx}_ip ON ${k.table} (ip, submitted_at)`,
  ]),
  'CREATE TABLE IF NOT EXISTS login_failures (ip TEXT NOT NULL, at INTEGER NOT NULL)',
];
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  schemaReady = true;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/register') return await submit(request, env, ctx, KINDS.reg);
      if (url.pathname === '/api/enquiry') return await submit(request, env, ctx, KINDS.enq);
      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return await admin(request, env, url);
    } catch (e) {
      console.error('worker error', e && e.stack || e);
      return json(500, { ok: false, message: 'Something went wrong. Please try again.' });
    }
    return env.ASSETS.fetch(request);
  },
};

// ---------------------------------------------------------------- helpers

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const bad = message => json(422, { ok: false, message });
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clientIp = req => req.headers.get('cf-connecting-ip') || 'unknown';
const nowSec = () => Math.floor(Date.now() / 1000);
// Browsers send Origin "null" on form posts from pages with a strict referrer policy, so also
// accept the browser's own Sec-Fetch-Site verdict.
const sameOrigin = (req, url) => {
  const origin = req.headers.get('origin');
  if (origin === url.origin) return true;
  return (!origin || origin === 'null') && req.headers.get('sec-fetch-site') === 'same-origin';
};
// IST timestamp, e.g. 27/10/2026 14:40
const istStamp = iso => {
  const d = new Date(new Date(iso).getTime() + 330 * 60000);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
const validEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// ---------------------------------------------------------------- form submissions

function checkRegistration(d) {
  for (const k of DATE_KEYS) {
    if (d[k] && !/^\d{2}\/\d{2}\/\d{4}$/.test(d[k])) return `${KINDS.reg.label[k]} is not a valid date.`;
  }
  if (d.email && !validEmail(d.email)) return 'Please enter a valid email address.';
  for (const k of ['phone', 'alt_phone']) {
    if ((k === 'phone' || d[k]) && d[k].replace(/\D/g, '').length < 10) return `Please enter a valid ${KINDS.reg.label[k]}.`;
  }
  if (!/^\d{6}$/.test(d.perm_pin)) return 'Please enter a 6-digit pin code.';
  if (d.comm_pin && !/^\d{6}$/.test(d.comm_pin)) return 'Please enter a 6-digit communication pin code.';
  if (!/^\d{1,3}$/.test(d.age) || +d.age < 15 || +d.age > 80) return 'Please enter a valid age.';
  if (!d.ndt_certification) d.ndt_certification = 'NOT SPECIFIED';
  return null;
}

function checkEnquiry(d) {
  if (d.email && !validEmail(d.email)) return 'Please enter a valid email address.';
  if (d.phone.replace(/\D/g, '').length < 10) return 'Please enter a valid phone number.';
  return null;
}

async function submit(request, env, ctx, kind) {
  const url = new URL(request.url);
  if (request.method !== 'POST') return json(405, { ok: false, message: 'Method not allowed.' });
  if (!sameOrigin(request, url)) return json(403, { ok: false, message: 'Forbidden.' });

  const raw = await request.text();
  if (raw.length > 20000) return json(413, { ok: false, message: 'Submission too large.' });
  let input;
  try { input = JSON.parse(raw); } catch { return json(400, { ok: false, message: 'Invalid submission.' }); }
  if (!input || typeof input !== 'object') return json(400, { ok: false, message: 'Invalid submission.' });
  if (input._honey) return json(200, { ok: true }); // bot filled the hidden trap field

  const data = {};
  for (const [key, label, required, max] of kind.fields) {
    let v = input[key];
    v = (typeof v === 'string' || typeof v === 'number') ? String(v).trim() : '';
    v = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    if (required && !v) return bad(`Please fill in ${label}.`);
    if ([...v].length > max) return bad(`${label} is too long.`);
    data[key] = v;
  }
  const problem = kind === KINDS.reg ? checkRegistration(data) : checkEnquiry(data);
  if (problem) return bad(problem);

  const db = env.DB;
  await ensureSchema(db);
  const ip = clientIp(request);
  const since = new Date(Date.now() - RATE_WINDOW * 1000).toISOString();
  const recent = await db.prepare(`SELECT COUNT(*) AS n FROM ${kind.table} WHERE ip = ? AND submitted_at > ?`).bind(ip, since).first();
  if (recent && recent.n >= RATE_LIMIT) return json(429, { ok: false, message: 'Too many submissions. Please try again later.' });

  const submittedAt = new Date().toISOString();
  const res = await db.prepare(`INSERT INTO ${kind.table} (${kind.keys.join(', ')}, ip, submitted_at) VALUES (${kind.keys.map(() => '?').join(', ')}, ?, ?)`)
    .bind(...kind.keys.map(k => data[k]), ip, submittedAt).run();
  const id = res.meta && res.meta.last_row_id;

  // the submission is already saved, so a slow or failed email must not hold up or fail the reply
  const alert = notify(env, kind, data, id, submittedAt).catch(e => console.error('email alert failed', e && (e.code || e.message || e)));
  if (ctx && ctx.waitUntil) ctx.waitUntil(alert); else await alert;
  return json(200, { ok: true });
}

async function notify(env, kind, data, id, submittedAt) {
  const rows = kind.keys.map(k => `<tr><td style="border:1px solid #ddd;background:#f6f8fa;font-weight:bold;width:38%;vertical-align:top">${esc(kind.label[k])}</td><td style="border:1px solid #ddd">${esc(data[k] || '—').replace(/\n/g, '<br>')}</td></tr>`).join('');
  const isReg = kind === KINDS.reg;
  const heading = isReg ? `New candidate registration #${id}` : `New website enquiry #${id}`;
  const link = `https://scoreqc.com${kind.base}/`;
  await sendMail(env, {
    subject: isReg ? `Candidate registration: ${data.full_name} – ${data.course_title}` : `Website enquiry: ${data.name}${data.interest ? ' – ' + data.interest : ''}`,
    replyTo: data.email || '',
    html: `<div style="font-family:Arial,sans-serif;font-size:14px"><h2>${esc(heading)}</h2><p>Submitted ${esc(istStamp(submittedAt))} IST</p><table cellpadding="8" style="border-collapse:collapse;max-width:680px;width:100%">${rows}</table><p>All ${kind.many}: ${link}</p></div>`,
    text: `${heading}\nSubmitted ${istStamp(submittedAt)} IST\n\n${kind.keys.map(k => `${kind.label[k]}: ${data[k] || '—'}`).join('\n')}\n\nAll ${kind.many}: ${link}`,
  });
}

async function sendMail(env, { subject, html, text, replyTo }) {
  const to = env.NOTIFY_TO, from = env.MAIL_FROM;
  if (!to || !from) return;
  if (env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: to.split(',').map(s => s.trim()), subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
    });
    if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 300)}`);
  } else if (env.EMAIL) {
    await env.EMAIL.send({ to, from, subject, html, text, ...(replyTo ? { replyTo } : {}) });
  }
}

// ---------------------------------------------------------------- staff admin

async function hmacKey(env) {
  const raw = new TextEncoder().encode('scoreqc-admin-session:' + env.ADMIN_PASSWORD);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function makeSession(env) {
  const exp = String(nowSec() + SESSION_HOURS * 3600);
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(exp));
  return exp + '.' + b64url(sig);
}
async function validSession(request, env) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)sq_admin=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || +exp < nowSec()) return false;
  const expected = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(exp));
  return timingSafeEqual(b64url(expected), sig);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function passwordMatches(env, given) {
  // compare SHA-256 digests so the comparison takes the same time whatever the input length
  const h = async s => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return timingSafeEqual(await h(given), await h(env.ADMIN_PASSWORD));
}
const cookie = (value, maxAge) => `sq_admin=${value}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
const redirect = (to, extra = {}) => new Response(null, { status: 303, headers: { location: to, 'cache-control': 'no-store', ...extra } });

async function admin(request, env, url) {
  if (!env.ADMIN_PASSWORD) return page('Not set up', '<p>The staff page is not set up yet: the ADMIN_PASSWORD secret is missing.</p>', 503);
  const db = env.DB;
  await ensureSchema(db);
  const path = url.pathname.replace(/\/+$/, '') || '/admin';

  if (path === '/admin/login') {
    if (request.method !== 'POST' || !sameOrigin(request, url)) return redirect('/admin/');
    const ip = clientIp(request);
    const since = nowSec() - LOGIN_WINDOW;
    const fails = await db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND at > ?').bind(ip, since).first();
    if (fails && fails.n >= LOGIN_LIMIT) return loginPage('Too many wrong attempts. Please wait 15 minutes and try again.', 429);
    const form = await request.formData();
    if (await passwordMatches(env, String(form.get('password') || ''))) {
      await db.prepare('DELETE FROM login_failures WHERE ip = ? OR at < ?').bind(ip, since).run();
      return redirect('/admin/', { 'set-cookie': cookie(await makeSession(env), SESSION_HOURS * 3600) });
    }
    await db.prepare('INSERT INTO login_failures (ip, at) VALUES (?, ?)').bind(ip, nowSec()).run();
    return loginPage('Wrong password.', 401);
  }
  if (path === '/admin/logout') return redirect('/admin/', { 'set-cookie': cookie('', 0) });

  if (!(await validSession(request, env))) return loginPage('', 200);

  const kind = (path === KINDS.enq.base || path.startsWith(KINDS.enq.base + '/')) ? KINDS.enq : KINDS.reg;
  const sub = path.slice(kind.base.length) || '/';
  const home = kind.base + '/';

  if (sub === '/delete') {
    if (request.method !== 'POST' || !sameOrigin(request, url)) return redirect(home);
    const id = parseInt(String((await request.formData()).get('id')), 10);
    if (id > 0) await db.prepare(`DELETE FROM ${kind.table} WHERE id = ?`).bind(id).run();
    return redirect(home);
  }

  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const where = q ? `WHERE ${kind.search.map(c => `${c} LIKE ?1`).join(' OR ')}` : '';
  const stmt = sql => q ? db.prepare(sql).bind('%' + q + '%') : db.prepare(sql);

  if (sub === '/export.csv') {
    const { results } = await stmt(`SELECT * FROM ${kind.table} ${where} ORDER BY id DESC`).all();
    const cell = v => {
      let s = String(v == null ? '' : v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const head = ['ID', 'Submitted (IST)', ...kind.keys.map(k => kind.label[k])];
    const lines = [head.map(cell).join(','), ...results.map(r => [r.id, istStamp(r.submitted_at), ...kind.keys.map(k => r[k])].map(cell).join(','))];
    return new Response('﻿' + lines.join('\r\n'), {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="scoreqc-${kind.many}-${new Date().toISOString().slice(0, 10)}.csv"`, 'cache-control': 'no-store' },
    });
  }
  if (sub !== '/') return redirect(home);

  const { results } = await stmt(`SELECT * FROM ${kind.table} ${where} ORDER BY id DESC LIMIT 500`).all();
  const total = await db.prepare(`SELECT COUNT(*) AS n FROM ${kind.table}`).first();
  const cards = results.map(r => {
    const [name, what, phone] = kind.summary(r);
    return `
    <details class="reg">
      <summary><span class="id">#${r.id}</span><b>${esc(name)}</b><span>${esc(what)}</span><span>${esc(phone)}</span><span class="when">${esc(istStamp(r.submitted_at))}</span></summary>
      <table>${kind.keys.map(k => `<tr><th>${esc(kind.label[k])}</th><td>${r[k] ? esc(r[k]).replace(/\n/g, '<br>') : '—'}</td></tr>`).join('')}</table>
      <div class="acts">
        ${r.email ? `<a href="mailto:${esc(r.email)}">Email</a>` : ''}
        <a href="tel:${esc(String(r.phone || '').replace(/[^\d+]/g, ''))}">Call</a>
        <form method="post" action="${kind.base}/delete" onsubmit="return confirm('Delete ${kind.one} #${r.id} (${esc(name).replace(/'/g, '')})? This cannot be undone.')"><input type="hidden" name="id" value="${r.id}"><button>Delete</button></form>
      </div>
    </details>`;
  }).join('');
  const qs = q ? '?q=' + encodeURIComponent(q) : '';
  const n = total ? total.n : 0;
  const tabs = Object.values(KINDS).map(k => `<a href="${k.base}/"${k === kind ? ' class="on"' : ''}>${k.title}</a>`).join('');
  return page(kind.title, `
    <nav class="tabs">${tabs}</nav>
    <div class="bar">
      <form method="get" action="${home}" class="search"><input name="q" value="${esc(q)}" placeholder="Search name, email, phone or ${kind === KINDS.reg ? 'course' : 'message'}"><button>Search</button>${q ? `<a href="${home}">Clear</a>` : ''}</form>
      <a class="btn" href="${kind.base}/export.csv${qs}">Download CSV (Excel)</a>
      <a href="/admin/logout">Log out</a>
    </div>
    <p class="count">${q ? `${results.length} matching · ` : ''}${n} ${n === 1 ? kind.one : kind.many} in total${results.length === 500 ? ' · showing the latest 500' : ''}</p>
    ${cards || `<p class="empty">No ${kind.many} yet.</p>`}`);
}

function loginPage(msg, status) {
  return page('Staff login', `
    <form method="post" action="/admin/login" class="login">
      <label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
      ${msg ? `<p class="err">${esc(msg)}</p>` : ''}
      <button>Log in</button>
    </form>`, status);
}

function page(title, body, status = 200) {
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(title)} | SCORE QC staff</title>
<link rel="icon" type="image/png" href="/assets/brand/scoreqc-mark-64.png">
<style>
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0d1b26;background:#f3f6f9}
header{background:#071a30;color:#fff;padding:16px 20px}header b{font-size:17px}header span{opacity:.7;margin-left:8px}
main{max-width:1000px;margin:0 auto;padding:24px 16px 60px}
.tabs{display:flex;gap:6px;margin-bottom:18px;border-bottom:1px solid #dde4ea}.tabs a{padding:10px 16px;text-decoration:none;font-weight:600;color:#5b6b78;border-bottom:3px solid transparent;margin-bottom:-1px}.tabs a.on{color:#0d1b26;border-color:#2f9e44}
.bar{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;margin-bottom:10px}.search{display:flex;gap:8px;flex:1 1 320px;align-items:center}
input{font:inherit;padding:10px 12px;border:1px solid #c9d3dc;border-radius:6px;width:100%;background:#fff}
button,.btn{font:inherit;font-weight:600;padding:10px 16px;border:0;border-radius:6px;background:#2f9e44;color:#fff;cursor:pointer;text-decoration:none;white-space:nowrap}
a{color:#1c67b0}.count{color:#5b6b78;font-size:14px;margin:6px 0 16px}.empty{color:#5b6b78}
.reg{background:#fff;border:1px solid #dde4ea;border-radius:8px;margin-bottom:10px}
.reg summary{display:flex;flex-wrap:wrap;gap:4px 16px;padding:14px 16px;cursor:pointer;align-items:baseline}
.reg summary .id{color:#8fa1ae;font-size:13px}.reg summary .when{margin-left:auto;color:#5b6b78;font-size:13px}
.reg table{width:100%;border-collapse:collapse;border-top:1px solid #eef2f5}.reg th,.reg td{text-align:left;vertical-align:top;padding:8px 16px;border-bottom:1px solid #eef2f5;font-size:14px}
.reg th{width:36%;color:#5b6b78;font-weight:600}.acts{display:flex;gap:16px;align-items:center;padding:12px 16px}.acts form{margin-left:auto}.acts button{background:#c0392b;padding:8px 14px}
.login{max-width:360px;margin:40px auto;background:#fff;border:1px solid #dde4ea;border-radius:8px;padding:28px}.login label{display:block;font-weight:600;margin-bottom:14px}
.login input{margin-top:6px}.login button{width:100%}.err{color:#c0392b}
@media (max-width:600px){.reg th{width:42%}.reg summary .when{margin-left:0;width:100%}}
</style></head><body><header><b>SCORE QC</b><span>Website registrations &amp; enquiries</span></header><main>${body}</main></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' } });
}
