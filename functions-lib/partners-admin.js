// The Partner Portal admin API, under /partners/api/admin/. Called from
// functions/_middleware.js after the Cloudflare Access sign-in is checked.
// Only "managers" can use it: the emails in _partners.json "managers" plus the
// PARTNER_MANAGERS Pages variable (comma-separated). See docs/PARTNERS.md.
//
// Everything lives in the private R2 bucket (PARTNER_FILES):
//   _partners.json                 the access list and file list
//   _backups/_partners-<time>.json a copy of the list before every change
//   _activity/<newest-first key>   one empty object per change, details in its metadata
//   <slug>/...                     each project's files

export const MANIFEST_KEY = '_partners.json';
export const RESERVED = new Set(['api', 'project', 'admin']);
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^@[a-z0-9.-]+\.[a-z]{2,}$/;
const PART_SIZE_MAX = 95 * 1024 * 1024; // Pages Functions take request bodies up to 100 MB

export function managersOf(manifest, env) {
  const list = [...(manifest.managers || []), ...String(env.PARTNER_MANAGERS || '').split(',')];
  return [...new Set(list.map((e) => String(e).trim().toLowerCase()).filter((e) => EMAIL.test(e)))];
}
export const isManager = (manifest, env, email) => managersOf(manifest, env).includes(email);

export async function loadManifestWithEtag(env) {
  const obj = await env.PARTNER_FILES.get(MANIFEST_KEY);
  if (!obj) return { manifest: { projects: [] }, etag: null };
  try { return { manifest: JSON.parse(await obj.text()), etag: obj.etag }; } catch { return { manifest: { projects: [] }, etag: obj.etag }; }
}

export async function adminApi(request, env, url, email) {
  const { manifest, etag } = await loadManifestWithEtag(env);
  if (!isManager(manifest, env, email)) return json({ error: 'Only Partner Portal admins can do this.' }, 403);
  const method = request.method;
  // Changes must come from this site's own pages (blocks cross-site requests that ride the sign-in cookie).
  if (method !== 'GET' && method !== 'HEAD') {
    if (request.headers.get('X-RAL-Admin') !== '1') return json({ error: 'Bad request.' }, 400);
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return json({ error: 'Bad request.' }, 400);
  }
  const route = url.pathname.replace(/^\/partners\/api\/admin\/?/, '');
  const q = url.searchParams;
  try {
    if (route === 'state' && method === 'GET') return json(await state(env, manifest, etag, email));
    if (route === 'manifest' && method === 'PUT') return await saveManifest(request, env, manifest, etag, email);
    if (route === 'file') {
      const key = checkKey(q.get('key'));
      if (!key) return json({ error: 'That file name isn’t allowed.' }, 400);
      if (method === 'PUT') {
        const len = Number(request.headers.get('Content-Length') || 0);
        if (!len || len > PART_SIZE_MAX) return json({ error: 'Send files over 95 MB in parts.' }, 413);
        const obj = await env.PARTNER_FILES.put(key, await sized(request, len), { httpMetadata: { contentType: request.headers.get('Content-Type') || undefined } });
        return json({ key, size: obj.size });
      }
      if (method === 'DELETE') {
        await env.PARTNER_FILES.delete(key);
        return json({ ok: true });
      }
    }
    if (route === 'folder' && method === 'DELETE') {
      const prefix = checkKey(q.get('prefix'));
      if (!prefix || !prefix.endsWith('/')) return json({ error: 'Bad folder.' }, 400);
      let n = 0, cursor;
      do {
        const res = await env.PARTNER_FILES.list({ prefix, cursor });
        const keys = (res.objects || []).map((o) => o.key);
        if (keys.length) { await env.PARTNER_FILES.delete(keys); n += keys.length; }
        cursor = res.truncated ? res.cursor : undefined;
      } while (cursor);
      return json({ deleted: n });
    }
    // Big files go up in parts: create, part (repeat), complete.
    if (route.startsWith('upload/')) {
      const key = checkKey(q.get('key'));
      if (!key) return json({ error: 'That file name isn’t allowed.' }, 400);
      const step = route.slice('upload/'.length);
      if (step === 'create' && method === 'POST') {
        const up = await env.PARTNER_FILES.createMultipartUpload(key, { httpMetadata: { contentType: q.get('type') || undefined } });
        return json({ uploadId: up.uploadId });
      }
      const up = env.PARTNER_FILES.resumeMultipartUpload(key, q.get('uploadId') || '');
      if (step === 'part' && method === 'PUT') {
        const n = Number(q.get('part'));
        const len = Number(request.headers.get('Content-Length') || 0);
        if (!Number.isInteger(n) || n < 1 || n > 10000 || !len || len > PART_SIZE_MAX) return json({ error: 'Bad part.' }, 400);
        return json(await up.uploadPart(n, await sized(request, len)));
      }
      if (step === 'complete' && method === 'POST') {
        const { parts } = await request.json();
        const obj = await up.complete(parts);
        return json({ key, size: obj.size });
      }
      if (step === 'abort' && method === 'POST') { await up.abort(); return json({ ok: true }); }
    }
    if (route === 'revoke' && method === 'POST') {
      const { email: who } = await request.json();
      const target = String(who || '').trim().toLowerCase();
      if (!EMAIL.test(target)) return json({ error: 'Enter a full email address.' }, 400);
      const result = await revokeSessions(env, target);
      await logActivity(env, email, `Signed ${target} out of the portal`);
      return json(result);
    }
    if (route === 'restore' && method === 'POST') {
      const { key } = await request.json();
      if (!/^_backups\/_partners-[\w.:-]+\.json$/.test(String(key))) return json({ error: 'Bad backup.' }, 400);
      const obj = await env.PARTNER_FILES.get(key);
      if (!obj) return json({ error: 'That backup is gone.' }, 404);
      const old = JSON.parse(await obj.text());
      return await writeManifest(env, manifest, etag, old, email, `Restored the access list from ${key.slice(19, 38).replace('T', ' ')} UTC`);
    }
    return json({ error: 'Not found.' }, 404);
  } catch (e) {
    return json({ error: `Something went wrong: ${String(e && e.message || e).slice(0, 200)}` }, 500);
  }
}

/* ------------------------------------------------------------------ state */

async function state(env, manifest, etag, email) {
  const files = {};
  let cursor;
  do {
    const res = await env.PARTNER_FILES.list({ cursor });
    for (const o of res.objects || []) {
      if (o.key.startsWith('_')) continue;
      const slug = o.key.split('/')[0];
      (files[slug] ||= []).push({ key: o.key, size: o.size, uploaded: o.uploaded });
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  const [activity, backups, access] = await Promise.all([recentActivity(env), recentBackups(env), accessUsers(env)]);
  return {
    email, etag, manifest,
    managersFromSettings: String(env.PARTNER_MANAGERS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
    files, activity, backups,
    access: { syncConfigured: accessConfigured(env), users: access },
  };
}

/* --------------------------------------------------------------- manifest */

async function saveManifest(request, env, manifest, etag, email) {
  const body = await request.json();
  if (body.etag !== etag) {
    return json({ error: 'Someone else changed the portal since you loaded this page. Reload to see their change, then try again.', conflict: true }, 409);
  }
  return writeManifest(env, manifest, etag, body.manifest, email, String(body.note || 'Updated the portal').slice(0, 900));
}

async function writeManifest(env, manifest, etag, next, email, note) {
  const problem = validate(next);
  if (problem) return json({ error: problem }, 400);
  // Keep the signed-in admin from locking themselves out.
  if (!managersOf(next, env).includes(email)) return json({ error: 'You can’t remove yourself as an admin. Ask the other admin to do it.' }, 400);
  if (etag) await env.PARTNER_FILES.put(`_backups/_partners-${new Date().toISOString()}.json`, JSON.stringify(manifest, null, 2), { httpMetadata: { contentType: 'application/json' } });
  const text = JSON.stringify(next, null, 2);
  const opts = { httpMetadata: { contentType: 'application/json' } };
  if (etag) opts.onlyIf = { etagMatches: etag };
  const obj = await env.PARTNER_FILES.put(MANIFEST_KEY, text, opts);
  if (!obj) return json({ error: 'Someone else changed the portal at the same moment. Reload and try again.', conflict: true }, 409);
  await logActivity(env, email, note);
  const access = await syncAccess(env, next);
  return json({ etag: obj.etag, access });
}

export function validate(m) {
  if (!m || typeof m !== 'object' || !Array.isArray(m.projects)) return 'The access list is malformed.';
  for (const k of ['admins', 'managers']) if (m[k] != null && !Array.isArray(m[k])) return `“${k}” must be a list.`;
  for (const e of m.managers || []) if (!EMAIL.test(String(e))) return `Admin “${e}” must be a full email address.`;
  for (const e of m.admins || []) if (!isEntry(e)) return `“${e}” isn’t an email address or @domain.`;
  const seen = new Set();
  for (const p of m.projects) {
    if (!p || !SLUG.test(String(p.slug)) || RESERVED.has(p.slug)) return `Project link name “${p && p.slug}” isn’t allowed. Use lowercase letters, numbers, and dashes.`;
    if (seen.has(p.slug)) return `Two projects use the link name “${p.slug}”.`;
    seen.add(p.slug);
    if (!String(p.name || '').trim()) return `Project “${p.slug}” needs a name.`;
    if (p.partners != null && !Array.isArray(p.partners)) return `Project “${p.slug}” partners must be a list.`;
    for (const e of p.partners || []) if (!isEntry(e)) return `“${e}” on ${p.name} isn’t an email address or @domain.`;
    if (p.items != null && !Array.isArray(p.items)) return `Project “${p.slug}” items must be a list.`;
    for (const it of p.items || []) {
      if (!it || !String(it.title || '').trim()) return `Every file on ${p.name} needs a title.`;
      if (!checkKey(`${p.slug}/${String(it.path || '').replace(/^\/+/, '')}`) || !it.path) return `File path “${it.path}” on ${p.name} isn’t allowed.`;
    }
  }
  if (JSON.stringify(m).length > 2_000_000) return 'The access list is too large.';
  return null;
}

const isEntry = (e) => { const s = String(e).trim().toLowerCase(); return EMAIL.test(s) || DOMAIN.test(s); };

// A storage key inside a project folder: slug/part/part..., no hidden or parent parts.
export function checkKey(key) {
  if (typeof key !== 'string' || key.length > 900) return null;
  const parts = key.split('/');
  if (!SLUG.test(parts[0]) || RESERVED.has(parts[0]) || parts.length < 2) return null;
  for (let i = 1; i < parts.length; i++) {
    const s = parts[i];
    if (s === '' && i === parts.length - 1) continue; // a folder prefix ends in /
    if (!s || s === '.' || s === '..' || s.startsWith('.') || /[\u0000-\u001f\\]/.test(s)) return null;
  }
  return key;
}

/* --------------------------------------------------------------- activity */

async function logActivity(env, by, note) {
  const rev = String(9e15 - Date.now()).padStart(16, '0'); // newest first when listed
  try {
    await env.PARTNER_FILES.put(`_activity/${rev}-${crypto.randomUUID().slice(0, 8)}`, '', {
      customMetadata: { at: new Date().toISOString(), by: by.slice(0, 200), note: note.slice(0, 1500) },
    });
  } catch { /* logging never blocks a change */ }
}

async function recentActivity(env) {
  try {
    const res = await env.PARTNER_FILES.list({ prefix: '_activity/', limit: 100, include: ['customMetadata'] });
    return (res.objects || []).map((o) => o.customMetadata || {}).filter((m) => m.at);
  } catch { return []; }
}

async function recentBackups(env) {
  try {
    const keys = [];
    let cursor;
    do {
      const res = await env.PARTNER_FILES.list({ prefix: '_backups/', cursor });
      for (const o of res.objects || []) keys.push(o.key);
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    return keys.sort().reverse().slice(0, 30);
  } catch { return []; }
}

/* ----------------------------------------------- Cloudflare Access (sign-in) */
// Optional. With CF_API_TOKEN, CF_ACCOUNT_ID, and ACCESS_POLICY_ID set, every save
// rewrites the "Partners" Access policy so exactly the people on the list can sign in.

const accessConfigured = (env) => Boolean(env.CF_API_TOKEN && env.CF_ACCOUNT_ID && env.ACCESS_POLICY_ID);

async function cf(env, path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  let body = null;
  try { body = await res.json(); } catch { /* empty */ }
  return { ok: res.ok && body && body.success !== false, status: res.status, body };
}

export function signInList(manifest, env) {
  const all = new Set();
  const add = (e) => { const s = String(e).trim().toLowerCase(); if (s) all.add(s); };
  (manifest.admins || []).forEach(add);
  managersOf(manifest, env).forEach(add);
  for (const p of manifest.projects || []) (p.partners || []).forEach(add);
  String(env.ACCESS_ALWAYS_ALLOW || '').split(',').forEach(add);
  return [...all].filter(isEntry).sort().map((s) => (s.startsWith('@') ? { email_domain: { domain: s.slice(1) } } : { email: { email: s } }));
}

async function syncAccess(env, manifest) {
  if (!accessConfigured(env)) return { synced: false, reason: 'not-configured' };
  const include = signInList(manifest, env);
  if (!include.length) return { synced: false, reason: 'The sign-in list would be empty, so it was left alone.' };
  // Reusable policy first, then a policy attached to the app.
  const paths = [`/access/policies/${env.ACCESS_POLICY_ID}`];
  if (env.ACCESS_APP_ID) paths.push(`/access/apps/${env.ACCESS_APP_ID}/policies/${env.ACCESS_POLICY_ID}`);
  for (const path of paths) {
    const cur = await cf(env, path);
    if (!cur.ok) continue;
    const p = cur.body.result;
    const body = { name: p.name, decision: p.decision, include, exclude: p.exclude || [], require: p.require || [] };
    for (const k of ['session_duration', 'approval_required', 'approval_groups', 'isolation_required', 'purpose_justification_required', 'purpose_justification_prompt', 'precedence']) {
      if (p[k] !== undefined && p[k] !== null) body[k] = p[k];
    }
    const put = await cf(env, path, { method: 'PUT', body: JSON.stringify(body) });
    if (put.ok) return { synced: true, count: include.length };
    return { synced: false, reason: `Cloudflare refused the update (${put.status}).` };
  }
  return { synced: false, reason: 'Couldn’t find the Access policy. Check ACCESS_POLICY_ID.' };
}

async function revokeSessions(env, email) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return { revoked: false, reason: 'not-configured' };
  const r = await cf(env, '/access/organizations/revoke_user', { method: 'POST', body: JSON.stringify({ email }) });
  // Free the seat too, if we can find it.
  try {
    const users = await cf(env, `/access/users?email=${encodeURIComponent(email)}`);
    const u = (users.body && users.body.result || []).find((x) => String(x.email).toLowerCase() === email);
    if (u && u.seat_uid) await cf(env, '/access/seats', { method: 'PATCH', body: JSON.stringify([{ seat_uid: u.seat_uid, access_seat: false, gateway_seat: false }]) });
  } catch { /* optional */ }
  return { revoked: r.ok, reason: r.ok ? undefined : `Cloudflare refused (${r.status}).` };
}

async function accessUsers(env) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return null;
  try {
    const out = [];
    for (let page = 1; page <= 10; page++) {
      const r = await cf(env, `/access/users?per_page=100&page=${page}`);
      if (!r.ok) return out.length ? out : null;
      const rows = r.body.result || [];
      for (const u of rows) out.push({ email: String(u.email || '').toLowerCase(), lastSignIn: u.last_successful_login || null, seat: Boolean(u.access_seat) });
      if (rows.length < 100) break;
    }
    return out;
  } catch { return null; }
}

// R2 needs to know a stream's length up front. On Cloudflare, pass the upload
// straight through without holding it in memory; elsewhere (local tests), buffer it.
async function sized(request, len) {
  if (typeof FixedLengthStream === 'undefined') return request.arrayBuffer();
  const { readable, writable } = new FixedLengthStream(len);
  request.body.pipeTo(writable).catch(() => {});
  return readable;
}

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
