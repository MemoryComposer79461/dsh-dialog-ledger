/**
 * dsh-dialog-ledger v2 — minimal read-only panel (search + evidence).
 * Zero-build React via window.__ModuleLoader__.load; only require('react').
 */
window.__ModuleLoader__.load({
  id: 'dsh-dialog-ledger',
  factory(require) {
    'use strict';
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const PLUGIN_ID = 'dsh-dialog-ledger';
    const NS = 'dialog-ledger';
    const API = '/dialog-ledger/api/';

    const DICTS = {
      en: { 'panel.title': 'Evidence Ledger', 'panel.search': 'Search', 'panel.loading': 'Loading…' },
      zh: { 'panel.title': '会话证据／查账', 'panel.search': '检索', 'panel.loading': '加载中…' },
    };

    const CSS = `
.dl-wrap { padding: 18px 22px 40px; height: 100%; overflow: auto; color: inherit; font-family: system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; font-size: 13px; line-height: 1.55; }
.dl-title { font-size: 18px; font-weight: 650; margin: 0 0 4px; }
.dl-sub { opacity: .62; margin-bottom: 14px; }
.dl-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
.dl-input { flex: 1 1 480px; min-width: 220px; padding: 7px 10px; border: 1px solid rgba(128,128,128,.38); border-radius: 7px; background: transparent; color: inherit; font: inherit; outline: none; }
.dl-input:focus { border-color: #4f8cff; }
.dl-select, .dl-btn { padding: 7px 10px; border: 1px solid rgba(128,128,128,.38); border-radius: 7px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.dl-scope { flex: 0 1 220px; width: 220px; max-width: 220px; min-width: 0; box-sizing: border-box; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dl-btn:hover { border-color: #4f8cff; }
.dl-btn.primary { background: #2f6fde; border-color: #2f6fde; color: #fff; }
.dl-btn:disabled { opacity: .5; cursor: default; }
.dl-meta { opacity: .65; font-size: 12px; margin: 6px 0 10px; }
.dl-layout { display: grid; grid-template-columns: minmax(260px, 1fr) minmax(0, 1.65fr); gap: 14px; align-items: start; }
@media (max-width: 820px) { .dl-layout { grid-template-columns: 1fr; } }
.dl-col { min-width: 0; }
.dl-card { border: 1px solid rgba(128,128,128,.25); border-radius: 9px; padding: 9px 11px; margin-bottom: 8px; background: rgba(128,128,128,.04); cursor: pointer; }
.dl-card:hover { border-color: rgba(79,140,255,.65); }
.dl-card.active { border-color: #4f8cff; box-shadow: 0 0 0 1px rgba(79,140,255,.25); }
.dl-cardhead { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.dl-time { opacity: .6; font-size: 12px; white-space: nowrap; }
.dl-trigger { font-size: 11px; padding: 1px 6px; border-radius: 10px; background: rgba(128,128,128,.16); opacity: .8; }
.dl-ctitle { font-weight: 600; margin: 3px 0; word-break: break-word; }
.dl-snip { opacity: .72; font-size: 12px; white-space: pre-wrap; word-break: break-word; margin-top: 2px; }
.dl-detail { border: 1px solid rgba(128,128,128,.25); border-radius: 9px; padding: 12px 14px; background: rgba(128,128,128,.03); min-width: 0; }
.dl-detail h3 { margin: 14px 0 6px; font-size: 13px; }
.dl-detail h4 { margin: 9px 0 4px; font-size: 12px; font-weight: 600; }
.dl-section { margin: 7px 0; }
.dl-pre { white-space: pre-wrap; word-break: break-word; font-family: "Cascadia Code", "Consolas", monospace; font-size: 12px; line-height: 1.5; background: rgba(128,128,128,.07); border-radius: 6px; padding: 8px 10px; margin: 4px 0; max-height: 360px; overflow: auto; }
.dl-code { font-family: "Cascadia Code", "Consolas", monospace; font-size: 11.5px; opacity: .8; word-break: break-all; }
.dl-tool { margin: 7px 0; }
.dl-tag { display: inline-block; font-size: 11px; border: 1px solid rgba(128,128,128,.3); border-radius: 4px; padding: 0 5px; margin-right: 5px; opacity: .8; }
.dl-err { color: #e05656; }
.dl-empty { opacity: .55; padding: 24px 4px; }
.dl-note { opacity: .6; font-size: 12px; margin: 6px 0; }
.dl-files { margin: 4px 0; padding-left: 18px; }
.dl-files li { margin: 2px 0; word-break: break-all; }
.dl-details summary { cursor: pointer; }
`;

    function LedgerIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18;
      const active = Boolean(props && props.active);
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
        'aria-hidden': true, focusable: 'false', style: { display: 'block', opacity: active ? 1 : 0.82 },
      },
      h('rect', { x: 4, y: 2.8, width: 16, height: 18.4, rx: 2.3, strokeWidth: active ? 1.7 : 1.5 }),
      h('path', { d: 'M8.2 2.8v18.4', strokeWidth: active ? 1.7 : 1.5 }),
      h('path', { d: 'M11.2 7.6h5.8M11.2 11.2h5.8M11.2 14.8h3.6', strokeWidth: 1.5, strokeLinecap: 'round' }));
    }

    const FIELD_LABEL = { user: '用户', injections: '注入/其他输入', assistant: 'Agent 回复', tools: '工具', files: '文件', title: '标题' };
    const TRIGGER_LABEL = { user: '用户', plugin: '插件', schedule: '定时', agent: 'Agent', subagent: '子代理', other: '其他', unknown: '未知' };

    function shortSid(sid) {
      const s = String(sid || '');
      return s.startsWith('session-') ? s.slice(8, 16) : s.slice(0, 8);
    }

    function sessionOptionLabel(s) {
      const t = String((s && s.title) || '').replace(/\s+/g, ' ').trim();
      const cut = t.length > 32 ? t.slice(0, 32) + '…' : t;
      const code = shortSid(s && s.sid);
      return (code ? '[' + code + '] ' : '') + (cut || '（无标题）') + '（' + (s && s.turns != null ? s.turns : '?') + ' 轮）';
    }

    function safeJson(res) {
      return res.text().then((t) => { try { return JSON.parse(t); } catch { return { ok: false, reason: 'bad-response', detail: t.slice(0, 200) }; } });
    }

    function copyText(s) {
      try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(s); return true; } } catch { /* ignore */ }
      try { const ta = document.createElement('textarea'); ta.value = s; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); return true; } catch { return false; }
    }

    function EvidenceView(props) {
      const e = props.ev || {};
      const meta = e.meta || {};
      return h('div', null,
        h('div', { className: 'dl-meta' },
          h('span', null, `触发 ${TRIGGER_LABEL[meta.trigger] || meta.trigger || '—'} · turn ${meta.turn ?? '—'} · ${meta.eventCount ?? '—'} 事件 · ${meta.stepCount ?? '—'} 步 · ${meta.endReason || '—'}`),
          props.full ? h('span', null, ' · 完整') : null),
        h('div', { className: 'dl-meta' },
          h('span', { className: 'dl-code' }, props.row.code || ''),
          ' · ', h('button', { className: 'dl-btn', onClick: () => copyText((props.row.code || '') + ' @ ' + (props.row.ts || '')), style: { padding: '2px 7px', fontSize: '11px' } }, '复制引用'),
          ' · ', h('a', { href: API + 'export?code=' + encodeURIComponent(props.row.code || ''), target: '_blank', rel: 'noreferrer', style: { color: 'inherit', opacity: .75, fontSize: '12px' } }, '导出原文 MD')),
        h('div', { className: 'dl-section' }, h('h3', null, `用户（${(e.user || []).length}）`), (e.user || []).length
          ? (e.user || []).map((u, i) => h('pre', { key: i, className: 'dl-pre' }, u.text || ''))
          : h('div', { className: 'dl-note' }, '（没有 source.kind=user 的消息；来自微信/定时/插件的输入见下方注入区）')),
        h('div', { className: 'dl-section' }, h('h3', null, `提示词注入 / 非 user 输入（${(e.injections || []).length} 组）`),
          (e.injections || []).length
            ? (e.injections || []).map((g, i) => h('details', { key: i, className: 'dl-details', style: { margin: '4px 0' } },
              h('summary', null, h('span', { className: 'dl-tag' }, g.kind || 'unknown'), g.form ? g.form + ' ' : '', g.summary ? '— ' + g.summary + ' ' : '', '× ' + (g.count || 1), g.truncated ? ' （截断）' : ''),
              h('pre', { className: 'dl-pre' }, g.text || '')))
            : h('div', { className: 'dl-note' }, '（无）')),
        h('div', { className: 'dl-section' }, h('h3', null, `Agent 回复（${(e.assistant || []).length}）`),
          (e.assistant || []).length ? (e.assistant || []).map((a, i) => h('pre', { key: i, className: 'dl-pre' }, a.text || '')) : h('div', { className: 'dl-note' }, '（无纯文本回复）')),
        e.reasoning ? h('div', { className: 'dl-section' }, h('h3', null, `reasoning（${e.reasoning.length}，默认不返回）`),
          (e.reasoning || []).map((r, i) => h('pre', { key: i, className: 'dl-pre' }, r.text || ''))) : null,
        h('div', { className: 'dl-section' }, h('h3', null, `工具调用（${(e.tools || []).length}${e.toolsOmitted ? ' 显示 / 共 ' + ((e.tools || []).length + e.toolsOmitted) : ''}）`),
          e.toolsOmitted ? h('div', { className: 'dl-note' }, `已省略 ${e.toolsOmitted} 个工具调用；点“完整证据”查看全部。`) : null,
          (e.tools || []).map((t, i) => h('details', { key: t.callId || i, className: 'dl-tool' },
            h('summary', null, h('span', { className: 'dl-tag' }, t.name || 'tool'), t.result && t.result.isError ? h('span', { className: 'dl-err' }, '错误 ') : null, String(t.callId || '').slice(0, 30)),
            h('div', { className: 'dl-code' }, '参数'), h('pre', { className: 'dl-pre' }, t.arguments || ''),
            t.result ? h('div', null, h('div', { className: 'dl-code' }, t.result.isError ? '结果（错误）' : '结果', t.result.truncated ? ' · 截断' : ''), h('pre', { className: 'dl-pre' }, t.result.text || '')) : h('div', { className: 'dl-note' }, '（无结果）')))),
        h('div', { className: 'dl-section' }, h('h3', null, `文件相关动作（${(e.files || []).length}${e.filesOmitted ? ' 显示 / 共 ' + ((e.files || []).length + e.filesOmitted) : ''}）`),
          (e.files || []).length ? h('ul', { className: 'dl-files' }, (e.files || []).map((f, i) => h('li', { key: i }, h('span', { className: 'dl-tag' }, f.operation || ''), f.path, f.tool ? ' · ' + f.tool : '', f.ok === false ? ' · 失败' : ''))) : h('div', { className: 'dl-note' }, '（无）')),
        (e.errors || []).length ? h('div', { className: 'dl-section' }, h('h3', { className: 'dl-err' }, `错误（${e.errors.length}）`), (e.errors || []).map((x, i) => h('pre', { key: i, className: 'dl-pre dl-err' }, (x.name || '') + ': ' + (x.text || '')))) : null,
        e.truncated ? h('div', { className: 'dl-note' }, '默认视图有截断（单块约 6000 字 / 工具前 15 个）；点“完整证据”取完整文本。') : null
      );
    }

    function makePanel(t) {
      return function LedgerPanel() {
        const [query, setQuery] = useState('');
        const [days, setDays] = useState('');
        const [order, setOrder] = useState('recent');
        const [sessions, setSessions] = useState([]);
        const [scope, setScope] = useState('');
        const [rows, setRows] = useState([]);
        const [total, setTotal] = useState(null);
        const [cursor, setCursor] = useState(null);
        const [searching, setSearching] = useState(false);
        const [error, setError] = useState('');
        const [selected, setSelected] = useState('');
        const [turn, setTurn] = useState(null);
        const [full, setFull] = useState(false);
        const [includeReasoning, setIncludeReasoning] = useState(false);

        const loadSearch = useCallback(async (cursorArg) => {
          setSearching(true); setError('');
          try {
            const params = new URLSearchParams();
            if (query.trim()) params.set('query', query.trim());
            if (days) params.set('days', days);
            if (order) params.set('order', order);
            if (scope) params.set('sid', scope);
            if (cursorArg) params.set('cursor', cursorArg);
            params.set('limit', '20');
            const res = await fetch(API + 'search?' + params.toString(), { headers: { accept: 'application/json' } });
            const data = await safeJson(res);
            if (!data.ok) { setError(data.reason || 'search failed'); setRows([]); setTotal(null); return; }
            const incoming = data.rows || [];
            setRows(cursorArg ? ((prev) => prev.concat(incoming)) : incoming);
            setTotal(data.total ?? incoming.length);
            setCursor(data.nextCursor || null);
          } catch (e) { setError(String(e && e.message ? e.message : e)); }
          finally { setSearching(false); }
        }, [query, days, order, scope]);

        const openTurn = useCallback(async (code, opts) => {
          setSelected(code); setTurn(null); setError('');
          const p = new URLSearchParams({ code });
          if (opts && opts.full) p.set('full', '1');
          if (opts && opts.includeReasoning) p.set('includeReasoning', '1');
          try {
            const res = await fetch(API + 'turn?' + p.toString(), { headers: { accept: 'application/json' } });
            const data = await safeJson(res);
            if (!data.ok) { setError(data.reason || 'turn failed'); return; }
            setTurn(data);
          } catch (e) { setError(String(e && e.message ? e.message : e)); }
        }, []);

        useEffect(() => {
          let alive = true;
          (async () => {
            try {
              const res = await fetch(API + 'sessions', { headers: { accept: 'application/json' } });
              const data = await safeJson(res);
              if (alive && data && data.ok && Array.isArray(data.sessions)) setSessions(data.sessions);
            } catch { /* selector stays at 全部对话 */ }
          })();
          return () => { alive = false; };
        }, []);

        useEffect(() => { loadSearch(null); }, [scope]); // initial + reload when the conversation scope changes

        const submit = (ev) => { if (ev) ev.preventDefault(); loadSearch(null); };
        const changeDays = (v) => { setDays(v); };
        const scopeSession = scope ? sessions.find((s) => s.sid === scope) : null;
        const scopeTitle = scopeSession ? (String(scopeSession.title || '').replace(/\s+/g, ' ').trim().slice(0, 32) || shortSid(scope)) : '';
        const scopeLabel = scope ? ' · 仅对话：' + (scopeTitle || shortSid(scope)) : '';
        const scopeSummary = scopeSession ? sessionOptionLabel(scopeSession) : scope ? shortSid(scope) : (sessions.length ? `全部对话（${sessions.length}）` : '全部对话');

        return h('div', { className: 'dl-wrap' },
          h('div', { className: 'dl-title' }, t('panel.title') || '会话证据／查账'),
          h('div', { className: 'dl-sub' }, '按内容或时间找回归一化的一整轮证据；可选全部对话，或指定某一个对话。点开看用户 / 注入 / Agent 回复 / 工具 / 文件。只读，不改账本。'),
          h('form', { className: 'dl-bar', onSubmit: submit },
            h('input', { className: 'dl-input', value: query, onChange: (e) => setQuery(e.target.value), placeholder: '检索对话内容：例如 第一人称、待处理问题清单、某个文件名或报错…', 'aria-label': '检索内容' }),
            h('select', { className: 'dl-select dl-scope', value: scope, onChange: (e) => setScope(e.target.value), title: '对话范围：' + scopeSummary, 'aria-label': '对话范围' },
              h('option', { value: '' }, sessions.length ? `全部对话（${sessions.length}）` : '全部对话'),
              sessions.length ? h('optgroup', { label: '指定对话' },
                sessions.map((s) => h('option', { key: s.sid, value: s.sid }, sessionOptionLabel(s)))) : null),
            h('select', { className: 'dl-select', value: days, onChange: (e) => changeDays(e.target.value), title: '按轮次发生时间' },
              h('option', { value: '' }, '全部时间'), h('option', { value: '3' }, '近 3 天'), h('option', { value: '7' }, '近 7 天'), h('option', { value: '30' }, '近 30 天')),
            h('select', { className: 'dl-select', value: order, onChange: (e) => setOrder(e.target.value), title: '排序' }, h('option', { value: 'recent' }, '最近优先'), h('option', { value: 'relevance' }, '相关度')),
            h('button', { className: 'dl-btn primary', type: 'submit', disabled: searching }, searching ? '检索中…' : '检索')),
          h('div', { className: 'dl-meta' }, total == null ? '' : `共 ${total} 条` + (rows.length ? `，已显示 ${rows.length}` : '') + scopeLabel, error ? h('span', { className: 'dl-err' }, ' · ' + error) : null),
          h('div', { className: 'dl-layout' },
            h('div', { className: 'dl-col' },
              rows.length === 0 && total === 0 ? h('div', { className: 'dl-empty' }, '没有命中。换一个关键词，或把时间范围改成“全部时间”、对话范围改成“全部对话”。') : null,
              rows.map((r) => h('div', { key: r.code, className: 'dl-card' + (r.code === selected ? ' active' : ''), onClick: () => { setFull(false); setIncludeReasoning(false); openTurn(r.code, { full: false, includeReasoning: false }); } },
                h('div', { className: 'dl-cardhead' }, h('span', { className: 'dl-time' }, r.ts || ''), h('span', { className: 'dl-trigger' }, TRIGGER_LABEL[r.trigger] || r.trigger || '未知'), r.toolsUsed && r.toolsUsed.length ? h('span', { className: 'dl-note' }, r.toolsUsed.slice(0, 4).map((x) => x.name + '×' + x.count).join(' ')) : null),
                h('div', { className: 'dl-ctitle' }, r.title || '（无标题）'),
                (r.snippets || []).slice(0, 2).map((s, i) => h('div', { key: i, className: 'dl-snip' }, h('span', { className: 'dl-tag' }, FIELD_LABEL[s.field] || s.field), s.text)),
                h('div', { className: 'dl-note dl-code' }, r.code))),
              cursor ? h('button', { className: 'dl-btn', onClick: () => loadSearch(cursor), disabled: searching }, '加载更多') : null),
            h('div', { className: 'dl-col' },
              turn ? h('div', { className: 'dl-detail' },
                h('div', { className: 'dl-cardhead' }, h('button', { className: 'dl-btn', onClick: () => { const next = !full; setFull(next); openTurn(selected, { full: next, includeReasoning }); } }, full ? '回到默认视图' : '完整证据'),
                  h('label', { style: { marginLeft: '8px', cursor: 'pointer', opacity: .8 } }, h('input', { type: 'checkbox', checked: includeReasoning, onChange: (e) => { setIncludeReasoning(e.target.checked); openTurn(selected, { full, includeReasoning: e.target.checked }); } }), ' reasoning')),
                h(EvidenceView, { ev: turn.evidence, row: turn.row, full }),
                turn.neighbors ? h('div', { className: 'dl-note' }, '相邻轮：', (turn.neighbors.before || []).map((x) => '← T' + x.turn + ' ' + x.title.slice(0, 20)).join(' ｜ '), '  ', (turn.neighbors.after || []).map((x) => '→ T' + x.turn + ' ' + x.title.slice(0, 20)).join(' ｜ ')) : null,
                h('div', { className: 'dl-note' }, '需要前后轮？该证据的 code 已可继续检索。'))
                : h('div', { className: 'dl-empty' }, selected ? (error ? '读取失败：' + error : '加载中…') : '从左侧选一条记录，查看这一整轮的原文证据。')),
          ));
      };
    }

    function apply(ctx) {
      ctx.effect(function () { return ctx.locale.register(NS, DICTS); }, PLUGIN_ID + ': dictionaries');
      const t = ctx.locale.bind(NS);
      ctx.effect(function () {
        if (typeof document === 'undefined' || document.head === null) return undefined;
        const selector = 'style[data-plugin="' + PLUGIN_ID + '"]';
        document.querySelectorAll(selector).forEach((node) => { if (node.parentNode) node.parentNode.removeChild(node); });
        const styleElement = document.createElement('style'); styleElement.setAttribute('data-plugin', PLUGIN_ID); styleElement.textContent = CSS; document.head.appendChild(styleElement);
        return function () { if (styleElement.parentNode) styleElement.parentNode.removeChild(styleElement); };
      }, PLUGIN_ID + ': styles');
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register({ name: 'sidebar.panellist', id: 'dialog-ledger', order: 25, locale: NS, label: function () { return t('panel.title') || '会话证据／查账'; } }, LedgerIcon);
      });
      const Panel = makePanel(t);
      ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: 'dialog-ledger', locale: NS }, Panel);
      });
    }

    return { name: PLUGIN_ID, inject: ['slots', 'locale'], apply: apply };
  },
});
