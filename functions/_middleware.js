// Runs in front of every page on the site (Cloudflare Pages Functions).
//
// 1. Sends the bare domain to www.
// 2. Password-protects every deployment on *.pages.dev (previews and staging).
//    Set PREVIEW_PASSWORD in Cloudflare Pages > Settings > Variables.
// 3. Serves the Partner Portal under /partners/. See docs/PARTNERS.md.
//    Cloudflare Access signs partners in by email code; this file checks the
//    Access token and decides which projects each person can see. Partner files
//    and the access list live in a private R2 bucket, never in this (public) repo.
//    /partners/admin/ and /partners/api/admin/ are the admin page and its API
//    (functions-lib/partners-admin.js), open only to Partner Portal admins.
import { adminApi, isManager, RESERVED } from '../functions-lib/partners-admin.js';

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const host = url.hostname;
  if (host === 'ralcompanies.com') { url.hostname = 'www.ralcompanies.com'; return Response.redirect(url.toString(), 301); }
  const handle = () => (isPartnerPath(url.pathname) ? partners(context, url) : next());
  const protectedHost = host.endsWith('.pages.dev');
  if (!protectedHost || !env.PREVIEW_PASSWORD) return handle();
  const auth = request.headers.get('Authorization') || '';
  const [scheme, encoded] = auth.split(' ');
  if (scheme === 'Basic' && encoded) {
    const [user, pass] = atob(encoded).split(':');
    if (user === 'ral' && pass === env.PREVIEW_PASSWORD) {
      const res = await handle();
      const out = new Response(res.body, res);
      out.headers.set('X-Robots-Tag', 'noindex, nofollow');
      return out;
    }
  }
  return new Response('RAL website preview. Sign in to continue.', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="RAL preview", charset="UTF-8"', 'X-Robots-Tag': 'noindex, nofollow' },
  });
}

/* ---------------------------------------------------------------- partners */

const MANIFEST_KEY = '_partners.json';
// Path segments under /partners/ that are not project slugs: RESERVED, from partners-admin.js.

export const isPartnerPath = (p) => p === '/partners' || p.startsWith('/partners/');

export async function partners({ request, env, next }, url) {
  const res = await partnersInner(request, env, next, url);
  const out = new Response(res.body, res);
  out.headers.set('Cache-Control', 'private, no-store');
  out.headers.set('X-Robots-Tag', 'noindex, nofollow');
  out.headers.set('Referrer-Policy', 'same-origin');
  return out;
}

async function partnersInner(request, env, next, url) {
  const path = url.pathname;
  const isAdminApi = path.startsWith('/partners/api/admin/');
  if (request.method !== 'GET' && request.method !== 'HEAD' && !isAdminApi) return text(405, 'Method not allowed.');
  if (path === '/partners') return redirect(url, '/partners/');
  if (path === '/partners/admin') return redirect(url, '/partners/admin/');
  const preview = previewEmail(url, env);
  if (!env.PARTNER_FILES || (!preview && (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD))) {
    return page(503, 'The Partner Portal is not set up yet', 'Please check back soon, or email partners@ralcompanies.com.');
  }
  const email = preview || await accessEmail(request, env);
  if (!email) {
    if (isAdminApi) return new Response(JSON.stringify({ error: 'Your sign-in expired. Reload the page to sign in again.' }), { status: 401, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    return page(401, 'Sign in to the Partner Portal', 'Partner Portal sign-in only works at www.ralcompanies.com/partners/.');
  }
  if (isAdminApi) return adminApi(request, env, url, email);
  const manifest = await loadManifest(env);
  const visible = projectsFor(manifest, email);

  const manager = isManager(manifest, env, email);
  if (path === '/partners/') return next();
  if (path === '/partners/admin/') {
    if (!manager) return page(403, 'This page is for Partner Portal admins', `You’re signed in as ${escapeHtml(email)}.`);
    return next();
  }
  if (path === '/partners/api/projects') {
    const projects = await Promise.all(visible.map(async (p) => withSizes(env, publicProject(p))));
    return json({ email, manager, projects });
  }

  const [, , slug, ...rest] = path.split('/'); // '', 'partners', slug, ...
  if (!slug || RESERVED.has(slug)) return page(404, 'Page not found', '');
  const project = visible.find((p) => p.slug === slug);
  if (!project) {
    return page(403, 'You don’t have access to this project', `You’re signed in as ${escapeHtml(email)}. If you should have access, email partners@ralcompanies.com.`);
  }
  // /partners/<slug>/ is the project page, built by Astro at /partners/project/.
  if (rest.length === 1 && rest[0] === '') {
    return env.ASSETS.fetch(new Request(new URL('/partners/project/', url), request));
  }
  return serveFile(env, url, request, project, rest);
}

export function projectsFor(manifest, email) {
  const e = email.toLowerCase();
  const admin = (manifest.admins || []).some((a) => matches(a, e));
  return (manifest.projects || []).filter((p) => p.slug && (admin || (p.partners || []).some((a) => matches(a, e))));
}

// An entry is a full address (jane@firm.com) or a whole domain (@firm.com).
const matches = (entry, email) => {
  const a = String(entry).trim().toLowerCase();
  return a.startsWith('@') ? email.endsWith(a) : a === email;
};

const publicProject = ({ slug, name, location, summary, items = [] }) => ({
  slug, name, location, summary,
  items: items.map(({ title, path = '', kind, folder, updated, description }) => ({
    title, path, kind, folder: folder || '', updated, description,
    // A path ending in / is an interactive page (a Claude artifact): open only, no download.
    type: String(path).endsWith('/') ? 'page' : 'file',
  })),
});

// Adds each file's size (bytes) from one listing of the project's folder in R2.
async function withSizes(env, project) {
  const sizes = new Map();
  let cursor;
  try {
    do {
      const res = await env.PARTNER_FILES.list({ prefix: `${project.slug}/`, cursor });
      for (const o of res.objects || []) sizes.set(o.key, o.size);
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
  } catch { /* sizes are optional */ }
  for (const it of project.items) {
    if (it.type === 'file') it.size = sizes.get(`${project.slug}/${it.path.replace(/^\/+/, '')}`) ?? null;
  }
  return project;
}

async function loadManifest(env) {
  const obj = await env.PARTNER_FILES.get(MANIFEST_KEY);
  if (!obj) return { projects: [] };
  try { return JSON.parse(await obj.text()); } catch { return { projects: [] }; }
}

async function serveFile(env, url, request, project, segments) {
  const slug = project.slug;
  // File names can have spaces and other characters, so decode each part of the address.
  let parts;
  try { parts = segments.map((s) => decodeURIComponent(s)); } catch { return page(404, 'Page not found', ''); }
  if (parts.some((s, i) => s.includes('/') || s === '..' || s.startsWith('.') || (s === '' && i < parts.length - 1))) {
    return page(404, 'Page not found', '');
  }
  const rest = parts.join('/');
  let key = `${slug}/${rest}`;
  if (key.endsWith('/')) key += 'index.html';
  let obj = await env.PARTNER_FILES.get(key);
  if (!obj && !rest.endsWith('/')) {
    // /partners/crozet-va/master-plan -> /partners/crozet-va/master-plan/
    if (await env.PARTNER_FILES.head(`${key}/index.html`)) return redirect(url, `${url.pathname}/`);
  }
  if (!obj) return page(404, 'File not found', 'This file may have moved. Go back to the project page.');
  const headers = new Headers();
  obj.writeHttpMetadata?.(headers);
  if (!headers.get('Content-Type')) headers.set('Content-Type', contentType(key));
  if (obj.httpEtag) headers.set('ETag', obj.httpEtag);
  // Interactive pages (paths ending in /) are view-only: no download, even by editing the link.
  const pagePrefixes = (project.items || []).map((i) => String(i.path || '').replace(/^\/+/, '')).filter((p) => p.endsWith('/'));
  if (url.searchParams.has('download') && pagePrefixes.some((p) => rest.startsWith(p))) {
    return page(403, 'This item can’t be downloaded', 'Interactive plans and models can be viewed here but not downloaded.');
  }
  if (url.searchParams.has('download')) {
    const name = parts[parts.length - 1] || 'download';
    headers.set('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  }
  return new Response(request.method === 'HEAD' ? null : obj.body, { headers });
}

const TYPES = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  woff2: 'font/woff2', glb: 'model/gltf-binary', mp4: 'video/mp4', zip: 'application/zip',
};
export const contentType = (key) => TYPES[key.split('.').pop().toLowerCase()] || 'application/octet-stream';

// Test mode for preview links. Access only runs on www, so on a password-protected
// *.pages.dev preview with PREVIEW_PARTNER_EMAIL set (Preview environment only),
// everyone who passes the preview password is treated as that email. Bind the
// Preview environment to a separate test bucket so previews never touch real files.
export function previewEmail(url, env) {
  if (!url.hostname.endsWith('.pages.dev') || !env.PREVIEW_PASSWORD || !env.PREVIEW_PARTNER_EMAIL) return null;
  const e = String(env.PREVIEW_PARTNER_EMAIL).trim().toLowerCase();
  return e.includes('@') ? e : null;
}

/* ------------------------------------------------- Cloudflare Access token */

// Returns the signed-in email, or null. The token is checked against the
// Access team's public keys, so a forged header or cookie is rejected.
export async function accessEmail(request, env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || cookie(request, 'CF_Authorization');
  if (!token) return null;
  try {
    const payload = await verifyJwt(token, env);
    return typeof payload.email === 'string' && payload.email ? payload.email.toLowerCase() : null;
  } catch { return null; }
}

let certCache = { team: null, at: 0, keys: [] };
async function accessKeys(team, force) {
  if (!force && certCache.team === team && Date.now() - certCache.at < 3600e3) return certCache.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error('certs');
  const { keys = [] } = await res.json();
  certCache = { team, at: Date.now(), keys };
  return keys;
}

async function verifyJwt(token, env) {
  const team = env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('shape');
  const header = JSON.parse(b64urlText(h));
  if (header.alg !== 'RS256') throw new Error('alg');
  let jwk = (await accessKeys(team)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(team, true)).find((k) => k.kid === header.kid); // keys rotate
  if (!jwk) throw new Error('kid');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error('sig');
  const payload = JSON.parse(b64urlText(p));
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) throw new Error('aud');
  if (payload.iss !== `https://${team}`) throw new Error('iss');
  if (typeof payload.exp !== 'number' || payload.exp < now) throw new Error('exp');
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) throw new Error('nbf');
  return payload;
}

const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const b64urlText = (s) => new TextDecoder().decode(b64urlBytes(s));
const cookie = (request, name) => {
  const m = (request.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
};

/* ---------------------------------------------------------------- responses */

const json = (data) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const text = (status, body) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
const redirect = (url, path) => Response.redirect(new URL(path + url.search, url).toString(), 302);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// A plain page for errors, in the site's colors, without needing the Astro build.
function page(status, title, body) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${title} | RAL Companies</title>
<style>body{margin:0;font:16px/1.55 "Hanken Grotesk",system-ui,sans-serif;background:#fff;color:#141413}main{max-width:36rem;margin:18vh auto 0;padding:0 1.5rem}p.k{font-size:.8125rem;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:#5d5b56;margin:0 0 1rem}h1{font:400 2rem/1.2 "Shippori Mincho B1",Georgia,serif;margin:0 0 1rem}a{color:inherit}</style></head>
<body><main><p class="k">RAL Companies · Partner Portal</p><h1>${title}</h1>${body ? `<p>${body}</p>` : ''}<p><a href="/partners/">Partner Portal home</a> · <a href="/">ralcompanies.com</a></p></main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
