/**
 * dsh-dialog-ledger v2 — slim host entry.
 *
 * Personal conversation evidence lookup:
 *   DSH session logs -> compressed per-turn evidence -> ledger row -> FTS index
 *   -> 3 read-only tools + minimal read-only panel API.
 *
 * No model calls, no context injection, no weekly workbook, no receipts or
 * audit reports.  Evidence is the product; summaries are deliberately out of
 * scope.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { runIngest, defaultSessionsBase } from './lib/v2ingest.js';
import { acquire, release } from './lib/lock.js';
import { registerLedgerTools } from './tools/toolface.js';
import { registerLedgerPanelApi } from './tools/panelapi.js';

export const inject = [];

export const DEFAULTS = Object.freeze({
  root: '',
  enabled: true,
  intervalSeconds: 60,
  offsetMinutes: 480,
});

export function readConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const rootRaw = typeof r.root === 'string' ? r.root.trim() : '';
  const root = rootRaw || path.join(os.homedir(), 'Desktop', '会话账本');
  const interval = Number(r.intervalSeconds);
  const offset = Number(r.offsetMinutes);
  return {
    root,
    enabled: r.enabled !== false,
    intervalSeconds: Number.isFinite(interval) && interval >= 1 ? Math.min(3600, Math.floor(interval)) : DEFAULTS.intervalSeconds,
    offsetMinutes: Number.isFinite(offset) ? Math.max(-840, Math.min(840, Math.floor(offset))) : DEFAULTS.offsetMinutes,
  };
}

function logOf(ctx) {
  const l = ctx && ctx.logger;
  return {
    info: l && typeof l.info === 'function' ? (...a) => l.info(...a) : () => {},
    warn: l && typeof l.warn === 'function' ? (...a) => l.warn(...a) : () => {},
    error: l && typeof l.error === 'function' ? (...a) => l.error(...a) : () => {},
  };
}

export function apply(ctx, config) {
  const cfg = readConfig(config);
  const log = logOf(ctx);
  if (!cfg.enabled) {
    log.info('[dsh-dialog-ledger] disabled (config.enabled=false)');
    return () => {};
  }

  const diagPath = path.join(os.tmpdir(), 'dsh-dialog-ledger-startup.log');
  const diag = (line) => {
    try {
      if (process.env.NODE_TEST_CONTEXT) return;
      try { if (fs.statSync(diagPath).size > 256 * 1024) fs.writeFileSync(diagPath, ''); } catch { /* ignore */ }
      fs.appendFileSync(diagPath, `${new Date().toISOString()} v2 ${line}\n`);
    } catch { /* diagnostics must never fail the plugin */ }
  };

  try { fs.mkdirSync(path.join(cfg.root, 'ledger'), { recursive: true }); } catch (e) { log.warn('[dsh-dialog-ledger] mkdir failed: ' + (e && e.message ? e.message : String(e))); }
  const sessionsBase = defaultSessionsBase();
  const instanceId = 'v2-' + randomUUID();
  diag(`apply root=${cfg.root} instanceId=${instanceId}`);

  // --- optional surfaces: tools + panel API ---------------------------------
  let toolFace = { registered: 0, dispose: () => {} };
  let panelApi = { registered: 0, dispose: () => {} };
  let toolsMounted = false; let apiMounted = false;
  let mountTimer = null; let disposed = false;
  const safeGet = (name) => { try { return ctx && typeof ctx.get === 'function' ? ctx.get(name) || null : null; } catch { return null; } };
  const mountOnce = () => {
    if (disposed) return;
    if (!toolsMounted && safeGet('tools')) {
      try {
        toolFace = registerLedgerTools(ctx, { getRoot: () => cfg.root, offsetMinutes: cfg.offsetMinutes, logger: log, now: Date.now });
        if (toolFace.registered > 0) { toolsMounted = true; diag('tools mounted registered=' + toolFace.registered); }
      } catch (e) { log.warn('[dsh-dialog-ledger] tools mount failed: ' + (e && e.message ? e.message : String(e))); }
    }
    if (!apiMounted && safeGet('webServer')) {
      try {
        panelApi = registerLedgerPanelApi(ctx, { getRoot: () => cfg.root, offsetMinutes: cfg.offsetMinutes, logger: log, version: '2.0.0' });
        if (panelApi.registered > 0) { apiMounted = true; diag('webServer mounted registered=' + panelApi.registered); }
      } catch (e) { log.warn('[dsh-dialog-ledger] panel API mount failed: ' + (e && e.message ? e.message : String(e))); }
    }
    if (toolsMounted && apiMounted && mountTimer) { clearInterval(mountTimer); mountTimer = null; }
    if (toolsMounted && apiMounted) diag('surfaces ready');
  };
  mountOnce();
  if (!(toolsMounted && apiMounted)) {
    mountTimer = setInterval(mountOnce, 2000);
    if (mountTimer && typeof mountTimer.unref === 'function') mountTimer.unref();
    if (ctx && typeof ctx.inject === 'function') {
      for (const svc of ['tools', 'webServer']) {
        try { ctx.inject([svc], () => mountOnce()); } catch { /* optional */ }
      }
    }
  }
  diag(`initial tools=${toolsMounted} webServer=${apiMounted}`);

  // --- single writer lock (held for the mount lifetime) ---------------------
  let mountLock = null;
  let lockRetryTimer = null;
  let tickTimer = null;
  let running = false;
  let inFlight = null;

  const clearTimers = () => {
    if (tickTimer) { try { clearInterval(tickTimer); } catch { /* ignore */ } tickTimer = null; }
    if (lockRetryTimer) { try { clearTimeout(lockRetryTimer); } catch { /* ignore */ } lockRetryTimer = null; }
  };

  const tick = () => {
    if (disposed || running) return;
    if (!mountLock || mountLock.lost) {
      log.warn('[dsh-dialog-ledger] lock lost: stop tick');
      clearTimers();
      try { if (mountLock) release(mountLock); } catch { /* ignore */ }
      mountLock = null;
      return;
    }
    running = true;
    const p = (async () => {
      try {
        const stat = runIngest({ root: cfg.root, offsetMinutes: cfg.offsetMinutes, sessionsBase, lock: mountLock, log });
        if (stat.errors && stat.errors.length) log.warn('[dsh-dialog-ledger] ingest errors: ' + stat.errors.slice(0, 3).join(' | '));
        if (!stat.ok) log.warn('[dsh-dialog-ledger] ingest incomplete: ' + stat.errors.slice(0, 2).join(' | '));
      } catch (e) {
        log.warn('[dsh-dialog-ledger] ingest exception: ' + (e && e.message ? e.message : String(e)));
      } finally { running = false; }
    })();
    inFlight = p;
    return p;
  };

  const startTicking = () => {
    if (disposed) return;
    clearTimers();
    try { tick(); } catch (e) { log.warn('[dsh-dialog-ledger] tick failed: ' + (e && e.message ? e.message : String(e))); }
    tickTimer = setInterval(() => { try { tick(); } catch { /* logged in tick */ } }, cfg.intervalSeconds * 1000);
    if (tickTimer && typeof tickTimer.unref === 'function') tickTimer.unref();
  };

  const scheduleLockRetry = () => {
    if (disposed || lockRetryTimer) return;
    lockRetryTimer = setTimeout(() => { lockRetryTimer = null; tryLock(); }, 30000);
    if (lockRetryTimer && typeof lockRetryTimer.unref === 'function') lockRetryTimer.unref();
  };

  const tryLock = () => {
    if (disposed) return;
    let h;
    try { h = acquire(cfg.root, { offsetMinutes: cfg.offsetMinutes, instanceId }); } catch (e) {
      log.warn('[dsh-dialog-ledger] acquire lock failed: ' + (e && e.message ? e.message : String(e)));
      scheduleLockRetry(); return;
    }
    if (!h || h.acquired !== true) {
      log.warn('[dsh-dialog-ledger] account root is locked by another writer; waiting 30s (' + (h && h.reason ? h.reason : 'busy') + ')');
      scheduleLockRetry(); return;
    }
    mountLock = h;
    diag('lock acquired instanceId=' + instanceId);
    startTicking();
  };
  tryLock();

  // --- lifecycle -------------------------------------------------------------
  let disposePromise = null;
  const dispose = () => {
    if (disposePromise) return disposePromise;
    disposed = true;
    clearTimers();
    if (mountTimer) { try { clearInterval(mountTimer); } catch { /* ignore */ } mountTimer = null; }
    try { toolFace.dispose(); } catch { /* ignore */ }
    try { panelApi.dispose(); } catch { /* ignore */ }
    try { if (mountLock) release(mountLock); } catch { /* ignore */ }
    mountLock = null;
    disposePromise = Promise.resolve(inFlight).catch(() => {}).then(() => { diag('disposed'); return { converged: true }; });
    return disposePromise;
  };
  if (ctx && typeof ctx.effect === 'function') { ctx.effect(() => dispose); return undefined; }
  return dispose;
}

export const __test__ = { readConfig, DEFAULTS };
