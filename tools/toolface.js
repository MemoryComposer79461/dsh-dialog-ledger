/**
 * v2 agent tools: exactly three read-only tools.
 *   ledger_search — content/date search (snippets + citation)
 *   ledger_turn   — whole-turn evidence bundle (user / injections / assistant / tools / files)
 *   ledger_health — counts + caller sessionId
 */
import { searchLedger, getTurn, summarize } from './ledgerapi.js';

const NAMES = Object.freeze({
  search: 'ledger_search', turn: 'ledger_turn', health: 'ledger_health',
});

const textBlock = (text) => [{ type: 'text', text }];
const jsonBlock = (value) => textBlock(JSON.stringify(value, null, 2));
const outputDef = (schema) => ({ schema, render: (_args, value) => jsonBlock(value) });

/** Build the three ToolDefinition objects. Pure; testable without Cordis. */
export function buildToolDefs(env = {}) {
  const getRoot = typeof env.getRoot === 'function' ? env.getRoot : () => String(env.root || '');
  const offsetMinutes = Number.isFinite(env.offsetMinutes) ? env.offsetMinutes : 480;
  const now = typeof env.now === 'function' ? env.now : () => Date.now();

  return [
    {
      name: NAMES.search,
      description: '在本地会话账本中按**对话内容**或时间查找历史轮次（全文检索，返回命中片段 + code + 时间）。'
        + '当需要为“几天前说过/做过什么”或记忆插件里的断言找依据时先用本工具；'
        + '默认最近优先。拿到 code 后用 ledger_turn 取整轮证据。'
        + '支持 query、from/to、days、month（按轮次发生月）、sid、order（recent|relevance）、limit、cursor。'
        + '引用时请附上 code（ledger://<code>）与时间。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '全文关键词（中文/英文；匹配用户、注入、Agent 回复、工具名/参数/结果、文件路径）' },
          keyword: { type: 'string', description: 'query 的兼容别名' },
          from: { type: 'string', description: '起始日期 YYYY-MM-DD（或 ISO 时间）' },
          to: { type: 'string', description: '结束日期 YYYY-MM-DD（含当天）' },
          days: { type: 'integer', description: '最近 N 天（与 from 取交集）；例：最近 3–4 天传 4' },
          month: { type: 'string', description: '轮次发生月 YYYY-MM（不是会话开始月）' },
          sid: { type: 'string', description: '会话 ID；省略=全库。当前会话 ID 可从 ledger_health.sessionId 取。' },
          order: { type: 'string', enum: ['recent', 'relevance'], description: '排序：recent 最近优先（默认）或 relevance 相关度' },
          limit: { type: 'integer', description: '每页条数（默认 20，最大 100）' },
          cursor: { type: 'string', description: '上一页 nextCursor；不传为第一页' },
        },
        additionalProperties: false,
      },
      output: outputDef({ type: 'object' }),
      execute: async (args = {}, exec = {}) => searchLedger(getRoot(), {
        query: args.query, keyword: args.keyword, from: args.from, to: args.to, days: args.days,
        month: args.month, sid: args.sid, order: args.order, limit: args.limit, cursor: args.cursor,
        nowMs: now(), offsetMinutes,
      }),
    },
    {
      name: NAMES.turn,
      description: '按 code 取**一整轮**的结构化证据：用户消息、提示词注入/非 user 输入（按 kind 分组）、'
        + 'Agent 文本回复、reasoning（默认不返回）、全部工具调用与结果摘要、文件相关动作、错误与 citation。'
        + '用于给“你当时说过/做过……”拿出原文依据。'
        + '默认对超长文本/工具结果做截断、最多返回前 15 个工具调用；需要完整原文时传 full:true。'
        + 'neighbors 可带前后轮摘要。引用请写 code（ledger://<code>）与时间。',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: '32 位轮次编码，来自 ledger_search 的 code 或记忆里保存的 ledger://<code>' },
          includeReasoning: { type: 'boolean', description: '是否返回 reasoning（默认 false）' },
          full: { type: 'boolean', description: '返回不截断的完整证据（默认 false；可能很大）' },
          neighbors: { type: 'integer', description: '前后各带 N 轮摘要（0–3，默认 0）' },
        },
        required: ['code'],
        additionalProperties: false,
      },
      output: outputDef({ type: 'object' }),
      execute: async (args = {}) => getTurn(getRoot(), args.code, {
        includeReasoning: args.includeReasoning === true, full: args.full === true,
        neighbors: args.neighbors, nowMs: now(), offsetMinutes,
      }),
    },
    {
      name: NAMES.health,
      description: '账本健康摘要 + 当前调用的 sessionId。返回行数、会话数、天数、证据缺失数、索引状态、最近一次 ingest。'
        + '需要查“当前会话”的证据时，先用它拿到 sessionId（或直接省略 sid 全库检索）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: outputDef({ type: 'object' }),
      execute: async (args = {}, exec = {}) => summarize(getRoot(), {
        sessionId: exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '',
      }),
    },
  ];
}

export function registerLedgerTools(ctx, env) {
  const out = { registered: 0, names: [], dispose: () => {} };
  let tools = null;
  try { if (ctx && typeof ctx.get === 'function') tools = ctx.get('tools'); } catch { tools = null; }
  if (!tools || typeof tools.register !== 'function') return out;
  const disposers = [];
  for (const def of buildToolDefs(env)) {
    try {
      const d = tools.register(def);
      if (typeof d === 'function') disposers.push(d);
      out.registered += 1;
      out.names.push(def.name);
    } catch (e) {
      if (env && env.logger && env.logger.warn) env.logger.warn('[dsh-dialog-ledger] tool register failed: ' + def.name + ': ' + (e && e.message ? e.message : String(e)));
    }
  }
  out.dispose = () => { for (const d of disposers) { try { d(); } catch { /* ignore */ } } };
  return out;
}

export { NAMES as TOOL_NAMES };
