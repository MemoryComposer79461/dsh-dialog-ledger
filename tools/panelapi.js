/**
 * v2 minimal read-only panel API: ping / search / turn / health / export.
 * All views use the same ledgerapi as the agent tools. Loopback-only with a
 * simple same-origin guard; optional env token for external access gating.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { searchLedger, getTurn, summarize, getEvidenceEvents, listSessions } from './ledgerapi.js';
import { buildEvidence, renderEvidenceMarkdown } from '../lib/evidence.js';

export const API_VERSION = 2;
export const API_PREFIX = '/dialog-ledger/api/';
export const API_ROUTES = ['ping', 'sessions', 'search', 'turn', 'health', 'export'];
export const PANEL_TOKEN_ENV = 'DSH_DIALOG_LEDGER_PANEL_TOKEN';
export const PANEL_TOKEN_HEADER = 'x-dialog-ledger-token';

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const boolParam = (v) => v === '1' || v === 'true' || v === 'yes';
const intParam = (v) => { if (v === undefined || v === null || v === '') return undefined; const n = Number(v); return Number.isInteger(n) ? n : undefined; };

function getToken(request, url) {
  const h = request.headers.get(PANEL_TOKEN_HEADER);
  if (h) return h;
  return url.searchParams.get('token') || '';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}

/** Returns {ok:true} or {ok:false,status,reason}. */
export function checkRequest(request) {
  const url = new URL(String(request && request.url ? request.url : ''), 'http://panel.local');
  const host = String(request.headers.get('host') || url.host || '');
  const hostName = host.replace(/:\d+$/, '');
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostName)) {
    return { ok: false, status: 403, reason: 'forbidden-origin', detail: '只接受回环 Host' };
  }
  const sfs = request.headers.get('sec-fetch-site');
  if (sfs && sfs !== 'same-origin') return { ok: false, status: 403, reason: 'forbidden-origin', detail: 'Sec-Fetch-Site=' + sfs };
  const origin = request.headers.get('origin') || request.headers.get('referer') || '';
  if (origin) {
    try {
      const u = new URL(origin);
      if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)) return { ok: false, status: 403, reason: 'forbidden-origin', detail: 'origin not loopback' };
    } catch { return { ok: false, status: 403, reason: 'forbidden-origin', detail: 'bad origin' }; }
  }
  const expected = process.env[PANEL_TOKEN_ENV] || '';
  if (expected && !safeEqual(getToken(request, url), expected)) return { ok: false, status: 401, reason: 'unauthorized' };
  return { ok: true };
}

function jsonResponse(status, obj, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...HEADERS, ...extraHeaders } });
}

function normalizeEnv(env) {
  return {
    getRoot: typeof env.getRoot === 'function' ? env.getRoot : () => String(env.root || ''),
    offsetMinutes: Number.isFinite(env.offsetMinutes) ? env.offsetMinutes : 480,
    version: env.version || '2.0.0',
    logger: env.logger || null,
  };
}

/** Pure route handler (no HTTP guard). Useful in tests. */
export function runPanelRoute(env, route, query = {}) {
  const e = normalizeEnv(env);
  const root = e.getRoot();
  if (route === 'ping') return { status: 200, json: { ok: true, at: new Date().toISOString(), version: e.version, api: API_VERSION } };
  if (route === 'health') return { status: 200, json: summarize(root, {}) };
  if (route === 'sessions') return { status: 200, json: listSessions(root) };
  if (route === 'search') {
    const q = {
      query: query.query ?? query.keyword,
      from: query.from, to: query.to, days: intParam(query.days), month: query.month, sid: query.sid,
      order: query.order === 'relevance' ? 'relevance' : 'recent', limit: intParam(query.limit), cursor: query.cursor,
      offsetMinutes: e.offsetMinutes,
    };
    return { status: 200, json: searchLedger(root, q) };
  }
  if (route === 'turn') {
    const r = getTurn(root, query.code, {
      includeReasoning: boolParam(query.includeReasoning), full: boolParam(query.full),
      neighbors: intParam(query.neighbors), offsetMinutes: e.offsetMinutes,
    });
    return { status: 200, json: r };
  }
  if (route === 'export') {
    const code = String(query.code || '').trim();
    if (!code) return { status: 400, json: { ok: false, reason: 'code-required' } };
    const got = getEvidenceEvents(root, code);
    if (!got.ok) return { status: 404, json: got };
    if (!got.read || !got.read.ok) return { status: 404, json: { ok: false, reason: 'evidence-missing', code } };
    const ev = buildEvidence(got.read.events, { turn: got.row.turn });
    const md = renderEvidenceMarkdown(ev, got.row);
    return {
      status: 200,
      headers: {
        'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store',
        'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(code + '.md')}`,
      },
      text: md,
    };
  }
  return { status: 404, json: { ok: false, reason: 'unknown-route', route } };
}

/** Make a web-standard Request -> Response resource for webServer.register. */
export function createPanelResource(env) {
  const e = normalizeEnv(env);
  return async function panelResource(request) {
    const method = String(request.method || 'GET').toUpperCase();
    const allow = 'GET, HEAD';
    if (method !== 'GET' && method !== 'HEAD') return jsonResponse(405, { ok: false, reason: 'method-not-allowed' }, { allow });
    const check = checkRequest(request);
    if (!check.ok) return jsonResponse(check.status, { ok: false, reason: check.reason, detail: check.detail });
    let url;
    try { url = new URL(request.url, 'http://panel.local'); } catch { return jsonResponse(400, { ok: false, reason: 'bad-url' }); }
    if (!url.pathname.startsWith(API_PREFIX)) return jsonResponse(404, { ok: false, reason: 'unknown-route' });
    const route = url.pathname.slice(API_PREFIX.length);
    if (!API_ROUTES.includes(route)) return jsonResponse(404, { ok: false, reason: 'unknown-route', route });
    const query = {};
    for (const [k, v] of url.searchParams.entries()) if (!(k in query)) query[k] = v;
    let r;
    try { r = runPanelRoute(e, route, query); } catch (err) {
      if (e.logger && e.logger.warn) e.logger.warn('[dsh-dialog-ledger] panel route error: ' + (err && err.message ? err.message : String(err)));
      return jsonResponse(500, { ok: false, reason: 'internal-error', detail: err && err.message ? err.message : String(err) });
    }
    const status = r.status || 200;
    if (r.text !== undefined) {
      return new Response(method === 'HEAD' ? null : r.text, { status, headers: r.headers || { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' } });
    }
    if (method === 'HEAD') return new Response(null, { status, headers: { ...HEADERS, ...(r.headers || {}) } });
    return new Response(JSON.stringify(r.json === undefined ? null : r.json), { status, headers: { ...HEADERS, ...(r.headers || {}) } });
  };
}

export function registerLedgerPanelApi(ctx, env) {
  const e = normalizeEnv(env);
  const out = { registered: 0, names: [], paths: [], dispose: () => {} };
  let webServer = null;
  try { if (ctx && typeof ctx.get === 'function') webServer = ctx.get('webServer'); } catch { webServer = null; }
  if (!webServer || typeof webServer.register !== 'function') return out;
  const resource = createPanelResource(e);
  const disposers = [];
  for (const route of API_ROUTES) {
    const routePath = API_PREFIX + route;
    try {
      const d = webServer.register({ kind: 'exact', path: routePath, resource });
      if (typeof d === 'function') disposers.push(d);
      out.registered += 1; out.names.push(route); out.paths.push(routePath);
    } catch (err) {
      if (e.logger && e.logger.warn) e.logger.warn('[dsh-dialog-ledger] panel route register failed: ' + routePath + ': ' + (err && err.message ? err.message : String(err)));
    }
  }
  out.dispose = () => { for (const d of disposers) { try { d(); } catch { /* ignore */ } } };
  return out;
}

export const __test__ = { normalizeEnv, getToken };
