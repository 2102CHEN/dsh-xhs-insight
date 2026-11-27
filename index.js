/**
 * xhs-insight — Host half.
 *
 * Reads the user's own Xiaohongshu collections through their own Chrome session,
 * stores them locally, filters by keyword, runs rule-based statistics, and can
 * hand a compact brief to the configured model for a deeper read.
 *
 * Surfaces: an HTTP workbench at /xhs-insight/ plus four agent tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { XhsSession } from './src/xhs.mjs';
import { Store } from './src/store.mjs';
import { filterNotes, ruleReport, buildBrief } from './src/analyze.mjs';

let z;
try { z = (await import('@deepseek-ai/schemastery')).default; } catch { z = undefined; }

export const inject = [];

export const Config = z === undefined ? undefined : z.object({
  enabled: z.boolean().default(true).volatile(),
  maxNotes: z.number().default(100).volatile(),
  withComments: z.boolean().default(true).volatile(),
  headless: z.boolean().default(false).volatile(),
  provider: z.string().default('').volatile(),
  model: z.string().default('').volatile(),
  dataDir: z.string().default('').volatile(),
});

const ROUTE = '/xhs-insight';
const SYSTEM = [
  '你是收藏内容分析师。用户会给你一段「分析要求」和一批从小红书收藏里筛出来的材料。',
  '',
  '工作边界（很重要）：',
  '- 你没有联网能力，也不能调用任何外部插件、skill 或工具；这是设计如此，不是故障。材料就是全部依据。',
  '- 因此不要写「我无法联网」「无法调用插件」「建议用某工具」这类说明，也不要输出工具方案或看板代码。',
  '- 要求里如果指定了分析方法（如三级编码、编码表、竞品矩阵），就在材料上按该方法执行。',
  '- 要求里如果包含材料之外的动作（搜集新数据、检索插件），跳过那一步，用材料能做的部分完成，最多在最后一行用一句话说明省略了什么。',
  '',
  '写什么：',
  '- 严格按分析要求里的任务、角度和输出形式来写；要求没规定的结构，你自己选最清楚的。',
  '- 只依据材料里出现的内容下结论，不编造数据、账号、互动量或材料里没有的观点。',
  '- 引用证据时用笔记标题指代。材料不足以支撑某个判断时，直接说「样本不足以判断」。',
  '- 用中文输出 Markdown，直接从分析开始，不要写导语和免责声明。',
].join('\n');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function readJson(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function splitKeywords(input) {
  return String(input || '').split(/[,，、;；\n]/).map(s => s.trim()).filter(Boolean);
}

export function apply(ctx, config) {
  const read = key => {
    const v = config?.[key];
    return v && typeof v.get === 'function' ? v.get() : v;
  };
  const enabled = () => read('enabled') !== false;
  const dataDir = () => {
    const custom = String(read('dataDir') || '').trim();
    if (custom) return custom.startsWith('~') ? path.join(os.homedir(), custom.slice(1)) : custom;
    return path.join(os.homedir(), '.dsh', 'xhs-insight');
  };
  const store = () => new Store(path.join(dataDir(), 'data.json'));
  const llm = () => (typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm);
  // The panel calls us over HTTP, which has no Agent. A tool call does, so any
  // xhs_* tool call refreshes this and lets the panel reuse a live parent.
  let parentAgent = null;
  const rememberAgent = exec => {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
      const candidate = exec && exec.agent ? exec.agent : agents?.currentInitiator?.();
      if (candidate && agents && agents.get(candidate.id) === candidate) parentAgent = candidate;
    } catch { /* attribution is best-effort */ }
  };
  const liveParent = sessionId => {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
    if (!agents) return null;
    const byId = sessionId ? agents.get(sessionId) : null;
    if (byId) return byId;
    if (parentAgent && agents.get(parentAgent.id) === parentAgent) return parentAgent;
    return null;
  };

  const analysisJob = {
    phase: 'idle', error: null, text: '', model: null, count: 0, scope: 'sample',
    progress: 0, total: 1, stage: '', startedAt: null, batches: 0,
  };

  const manager = createSyncManager({
    dataDir,
    store,
    getOptions: () => ({
      maxNotes: Number(read('maxNotes')) || 30,
      withComments: read('withComments') !== false,
      headless: read('headless') === true,
    }),
    log: ctx.logger,
  });

  /* ---------------- tools ---------------- */
  ctx.inject(['tools'], async scope => {
    let defineTool;
    try { ({ defineTool } = await import('@deepseek-ai/dsh-tools')); }
    catch (e) { scope.logger?.warn?.('xhs-insight: tools 不可用，跳过工具注册'); return; }

    const textOutput = {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    };

    const statusTool = defineTool({
      name: 'xhs_status',
      description: '查看小红书收藏同步状态：是否已同步、库内条数、最近一次同步结果、浏览器登录态。',
      parameters: {},
      output: textOutput,
      async execute(_args, exec) {
        rememberAgent(exec);
        const state = store().read();
        const s = manager.status();
        return JSON.stringify({
          notes: state.notes.length,
          userId: state.userId || null,
          syncedAt: state.syncedAt,
          phase: s.phase,
          message: s.message,
          error: s.error,
          progress: s.progress,
          total: s.total,
          dataFile: path.join(dataDir(), 'data.json'),
          chromeProfile: path.join(dataDir(), 'chrome-profile'),
        }, null, 2);
      },
    });

    const syncTool = defineTool({
      name: 'xhs_sync',
      description: '打开本机 Chrome 读取小红书收藏（首次需要用户扫码登录），把收藏列表、正文、点赞、评论数、评论内容抓回本地。可先用关键词只读命中的笔记。',
      parameters: {
        maxNotes: { type: 'integer', description: '本次最多读取多少条，默认 100，上限 500。', required: false },
        keywords: { type: 'string', description: '只读标题/作者命中这些关键词的收藏，逗号分隔；留空读全部。', required: false },
        withComments: { type: 'boolean', description: '是否连评论内容一起读，默认 true。', required: false },
      },
      output: textOutput,
      async execute(args, exec) {
        rememberAgent(exec);
        const started = manager.start({
          maxNotes: Number(args?.maxNotes) || undefined,
          keywords: splitKeywords(args?.keywords),
          withComments: typeof args?.withComments === 'boolean' ? args.withComments : undefined,
        });
        return started.ok
          ? `已启动同步：最多 ${started.maxNotes} 条${started.keywords.length ? `，关键词 ${started.keywords.join(' / ')}` : ''}，含评论=${started.withComments}。浏览器窗口会弹出；首次需要扫码登录。用 xhs_status 查看进度。`
          : `无法启动：${started.reason}`;
      },
    });

    const queryTool = defineTool({
      name: 'xhs_query',
      description: '按关键词筛选已同步的小红书收藏，返回命中笔记（标题/作者/点赞/评论数/标签/正文摘要）和规则统计。关键词用逗号分隔。',
      parameters: {
        keywords: { type: 'string', description: '关键词，逗号分隔；留空表示全部。', required: false },
        mode: { type: 'string', description: 'any=命中任一，all=全部命中。默认 any。', required: false },
        days: { type: 'integer', description: '只看最近 N 天发布的，0 表示不限。', required: false },
        includeComments: { type: 'boolean', description: '关键词是否也匹配评论内容。', required: false },
        limit: { type: 'integer', description: '最多返回多少条笔记明细，默认 12。', required: false },
      },
      output: textOutput,
      async execute(args, exec) {
        rememberAgent(exec);
        const state = store().read();
        if (!state.notes.length) return '本地还没有收藏数据。先运行 xhs_sync 读取收藏。';
        const keywords = splitKeywords(args?.keywords);
        const notes = filterNotes(state.notes, {
          keywords, mode: args?.mode === 'all' ? 'all' : 'any',
          days: Number(args?.days) || 0, includeComments: args?.includeComments === true,
        });
        const report = ruleReport(notes, keywords);
        const limit = Math.min(Number(args?.limit) || 12, 40);
        const lines = [
          `命中 ${notes.length} / ${state.notes.length} 条${keywords.length ? `，关键词：${keywords.join(' / ')}` : ''}`,
          `总点赞 ${report.likes}，总评论 ${report.comments}，平均点赞 ${report.avgLikes}`,
          `标签 Top：${report.topTags.slice(0, 8).map(t => `${t.name}(${t.count})`).join('、') || '无'}`,
          `作者 Top：${report.topAuthors.slice(0, 5).map(t => `${t.name}(${t.count})`).join('、') || '无'}`,
          '',
        ];
        notes.slice(0, limit).forEach((n, i) => {
          lines.push(`${i + 1}. ${n.title || '(无标题)'}｜@${n.author || '?'}｜赞${n.likes} 评${n.commentsCount ?? 0}`);
          if (n.tags?.length) lines.push(`   标签：${n.tags.join(' ')}`);
          if (n.desc) lines.push(`   ${String(n.desc).replace(/\s+/g, ' ').slice(0, 120)}`);
        });
        if (notes.length > limit) lines.push(`…其余 ${notes.length - limit} 条未展开，可调大 limit 或用看板查看。`);
        return lines.join('\n');
      },
    });

    const analyzeTool = defineTool({
      name: 'xhs_analyze',
      description: '对筛选后的收藏做文本分析：先给规则统计，再（可选）调用 DSH 当前模型按用户写的要求深读。full=true 时逐批读完全部筛选结果的正文与评论。',
      parameters: {
        keywords: { type: 'string', description: '关键词，逗号分隔；留空表示全部。', required: false },
        instruction: { type: 'string', description: '分析要求，例如「总结消费偏好，找出反复出现的品牌与价格带，给 3 条建议」。', required: true },
        mode: { type: 'string', description: 'any 或 all。', required: false },
        days: { type: 'integer', description: '最近 N 天，0 为不限。', required: false },
        useModel: { type: 'boolean', description: '是否调用模型深读，默认 true。', required: false },
        full: { type: 'boolean', description: 'true=分批判读全部筛选结果（慢、贵）；false=只发样本摘要，默认 false。', required: false },
      },
      output: textOutput,
      async execute(args, exec) {
        const state = store().read();
        if (!state.notes.length) return '本地还没有收藏数据，先运行 xhs_sync。';
        const keywords = splitKeywords(args?.keywords);
        const notes = filterNotes(state.notes, {
          keywords, mode: args?.mode === 'all' ? 'all' : 'any', days: Number(args?.days) || 0,
          includeComments: true,
        });
        const report = ruleReport(notes, keywords);
        if (!notes.length) return '筛选后没有笔记，换个关键词试试。';
        let analysis = null, modelError = null, modelLabel = '';
        if (args?.useModel !== false) {
          try {
            const out = await runAnalysis(ctx, llm(), {
              notes, report, instruction: args?.instruction,
              mode: args?.full === true ? 'full' : 'sample',
              provider: read('provider'), model: read('model'), signal: exec?.signal,
            });
            analysis = out.text;
            modelLabel = `${out.provider} / ${out.model}`;
          } catch (e) { modelError = e?.message || String(e); }
        }
        return [
          `规则统计（${notes.length} 条）：`,
          `总点赞 ${report.likes}，总评论 ${report.comments}，平均点赞 ${report.avgLikes}。`,
          `标签 Top：${report.topTags.slice(0, 8).map(t => `${t.name}(${t.count})`).join('、') || '无'}`,
          `作者 Top：${report.topAuthors.slice(0, 5).map(t => `${t.name}(${t.count})`).join('、') || '无'}`,
          `价格带：${report.priceBands.map(t => `${t.name}(${t.count})`).join('、') || '未识别'}`,
          '',
          analysis ? `模型分析：\n${analysis}` : `模型分析未执行${modelError ? `（${modelError}）` : ''}。`,
        ].join('\n');
      },
    });

    const agentAnalyzeTool = defineTool({
      name: 'xhs_agent_analyze',
      description: '启动一个带工具的子会话分析收藏：子会话可以调用 xhs_query 取数、搜索插件、加载 skill，再按用户要求输出分析。适合需要工具或方法论的深度分析。',
      parameters: {
        instruction: { type: 'string', description: '分析要求（提示词）。', required: true },
        keywords: { type: 'string', description: '筛选关键词，逗号分隔；留空为全部。', required: false },
        days: { type: 'integer', description: '最近 N 天，0 为不限。', required: false },
        mode: { type: 'string', description: 'any 或 all。', required: false },
      },
      output: textOutput,
      timeoutMs: 900000,
      async execute(args, exec) {
        rememberAgent(exec);
        const state = store().read();
        if (!state.notes.length) return '本地还没有收藏数据，先同步。';
        const keywords = splitKeywords(args?.keywords);
        const notes = filterNotes(state.notes, {
          keywords, mode: args?.mode === 'all' ? 'all' : 'any', days: Number(args?.days) || 0, includeComments: true,
        });
        if (!notes.length) return '筛选后没有笔记。';
        const parent = liveParent();
        try {
          const out = await runAgentAnalysis(ctx, {
            instruction: args?.instruction, keywords, days: Number(args?.days) || 0,
            mode: 'agent', scopeNote: `${notes.length} 条`, parent, signal: exec?.signal,
          });
          return out.text;
        } catch (e) {
          return '子会话分析失败：' + (e?.message || e);
        }
      },
    });

    try {
      scope.effect(() => scope.tools.register(statusTool), 'xhs-insight: status tool');
      scope.effect(() => scope.tools.register(agentAnalyzeTool), 'xhs-insight: agent analyze tool');
      scope.effect(() => scope.tools.register(syncTool), 'xhs-insight: sync tool');
      scope.effect(() => scope.tools.register(queryTool), 'xhs-insight: query tool');
      scope.effect(() => scope.tools.register(analyzeTool), 'xhs-insight: analyze tool');
    } catch (e) {
      scope.logger?.warn?.('xhs-insight: 工具注册失败 %s', e?.message || e);
    }
  });

  /* ---------------- routes ---------------- */
  ctx.inject(['webServer'], scope => {
    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: async (req, res) => {
        try {
          if (!enabled()) return sendJson(res, 503, { error: '插件已停用' });
          const url = new URL(req.url, 'http://127.0.0.1');
          const p = url.pathname.replace(/\/+$/, '') || ROUTE;

          if (req.method === 'GET' && (p === ROUTE || p === ROUTE + '/index.html')) {
            const file = new URL('./web/panel.html', import.meta.url);
            const html = fs.readFileSync(file, 'utf8');
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(html);
          }

          if (req.method === 'GET' && p === ROUTE + '/api/state') {
            const state = store().read();
            return sendJson(res, 200, {
              notes: state.notes.length,
              userId: state.userId || null,
              syncedAt: state.syncedAt,
              status: manager.status(),
              config: {
                maxNotes: Number(read('maxNotes')) || 30,
                withComments: read('withComments') !== false,
                provider: read('provider') || '',
                model: read('model') || '',
                dataDir: dataDir(),
              },
            });
          }

          if (req.method === 'POST' && p === ROUTE + '/api/sync') {
            const body = await readJson(req);
            const out = manager.start({
              maxNotes: Number(body?.maxNotes) || undefined,
              keywords: splitKeywords(body?.keywords),
              withComments: typeof body?.withComments === 'boolean' ? body.withComments : undefined,
            });
            return sendJson(res, out.ok ? 200 : 409, out);
          }

          if (req.method === 'POST' && p === ROUTE + '/api/stop') {
            manager.stop();
            return sendJson(res, 200, { ok: true });
          }

          if (req.method === 'GET' && p === ROUTE + '/api/diag/models') {
            const out = { hasLlm: false, providers: [], models: {}, selection: null, error: null };
            try {
              const l = llm();
              out.hasLlm = Boolean(l);
              if (l) {
                out.methods = Object.keys(l).filter(k => typeof l[k] === 'function');
                out.providers = l.listProviders?.() || [];
                for (const prov of out.providers) {
                  try { out.models[prov.id] = await l.listModels(prov.id); }
                  catch (e) { out.models[prov.id] = 'ERR ' + (e?.message || e); }
                }
                try { out.modelsAll = await l.listModels?.(); } catch (e) { out.modelsAll = 'ERR ' + (e?.message || e); }
              }
              const adm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined;
              out.hasAgentDefault = Boolean(adm);
              if (adm?.currentSelection) out.selection = adm.currentSelection();
            } catch (e) { out.error = e?.message || String(e); }
            return sendJson(res, 200, out);
          }

          if (req.method === 'GET' && p === ROUTE + '/api/notes') {
            const keywords = splitKeywords(url.searchParams.get('keywords'));
            const mode = url.searchParams.get('mode') === 'all' ? 'all' : 'any';
            const days = Number(url.searchParams.get('days')) || 0;
            const includeComments = url.searchParams.get('includeComments') === '1';
            const state = store().read();
            const notes = filterNotes(state.notes, { keywords, mode, days, includeComments });
            const report = ruleReport(notes, keywords);
            return sendJson(res, 200, {
              total: state.notes.length,
              syncedAt: state.syncedAt,
              notes: notes.slice(0, 300).map(n => ({
                id: n.id, title: n.title, author: n.author, url: n.url,
                likes: n.likes, collected: n.collected,
                commentsCount: n.commentsCount ?? (n.comments || []).length,
                tags: n.tags || [], publishedAt: n.publishedAt, capturedAt: n.capturedAt,
                desc: String(n.desc || '').slice(0, 1600),
                comments: (n.comments || []).slice(0, 30),
              })),
              report,
            });
          }

          if (req.method === 'POST' && p === ROUTE + '/api/analyze') {
            if (analysisJob.phase === 'running') return sendJson(res, 409, { error: '已有分析在跑，等它结束。' });
            const body = await readJson(req);
            const keywords = splitKeywords(body?.keywords);
            const mode = body?.mode === 'all' ? 'all' : 'any';
            const days = Number(body?.days) || 0;
            const scope = body?.scope === 'agent' ? 'agent' : body?.scope === 'full' ? 'full' : 'sample';
            const state = store().read();
            const notes = filterNotes(state.notes, { keywords, mode, days, includeComments: true });
            if (!notes.length) return sendJson(res, 400, { error: '筛选后没有笔记，换个关键词试试。' });

            Object.assign(analysisJob, {
              phase: 'running', error: null, text: '', model: null, count: notes.length,
              scope, progress: 0, total: 1, stage: '准备材料', startedAt: new Date().toISOString(),
            });
            const report = ruleReport(notes, keywords);

            if (scope === 'agent') {
              const parent = liveParent(String(body?.session || ''));
              if (!parent) {
                Object.assign(analysisJob, { phase: 'error', error: 'Agent 分析需要一个活着的会话：先在对话里调用一次 xhs_status，或直接用 xhs_agent_analyze。' });
                return sendJson(res, 200, { ok: true, count: notes.length, scope });
              }
              (async () => {
                try {
                  const out = await runAgentAnalysis(ctx, {
                    instruction: body?.instruction, keywords, days, mode: scope,
                    scopeNote: `${notes.length} 条`, parent,
                    onProgress: p2 => { analysisJob.progress = p2.index; analysisJob.total = p2.total; analysisJob.stage = '子会话分析'; },
                  });
                  analysisJob.text = out.text;
                  analysisJob.model = { provider: 'subagent', model: 'spawn' };
                  analysisJob.phase = 'done';
                } catch (e) {
                  analysisJob.error = e?.message || String(e);
                  analysisJob.phase = 'error';
                }
              })();
              return sendJson(res, 200, { ok: true, count: notes.length, scope });
            }

            (async () => {
              try {
                const out = await runAnalysis(ctx, llm(), {
                  notes, report, instruction: body?.instruction, mode: scope,
                  provider: read('provider'), model: read('model'),
                  onProgress: p2 => {
                    analysisJob.progress = p2.index;
                    analysisJob.total = p2.total;
                    analysisJob.stage = p2.stage === 'digest' ? '逐批阅读' : p2.stage === 'reduce' ? '汇总' : '生成';
                  },
                });
                analysisJob.text = out.text;
                analysisJob.model = { provider: out.provider, model: out.model };
                analysisJob.batches = out.batches;
                analysisJob.phase = 'done';
              } catch (e) {
                analysisJob.error = e?.message || String(e);
                analysisJob.phase = 'error';
              }
            })();

            return sendJson(res, 200, { ok: true, count: notes.length, scope });
          }

          if (req.method === 'GET' && p === ROUTE + '/api/analyze/status') {
            return sendJson(res, 200, analysisJob);
          }

          if (req.method === 'GET' && p === ROUTE + '/api/notes') {
            const keywords = splitKeywords(url.searchParams.get('keywords'));
            const mode = url.searchParams.get('mode') === 'all' ? 'all' : 'any';
            const days = Number(url.searchParams.get('days')) || 0;
            const includeComments = url.searchParams.get('includeComments') === '1';
            const state = store().read();
            const notes = filterNotes(state.notes, { keywords, mode, days, includeComments });
            const report = ruleReport(notes, keywords);
            return sendJson(res, 200, {
              total: state.notes.length,
              syncedAt: state.syncedAt,
              notes: notes.slice(0, 300).map(n => ({
                id: n.id, title: n.title, author: n.author, url: n.url,
                likes: n.likes, collected: n.collected,
                commentsCount: n.commentsCount ?? (n.comments || []).length,
                tags: n.tags || [], publishedAt: n.publishedAt, capturedAt: n.capturedAt,
                desc: String(n.desc || '').slice(0, 1600),
                comments: (n.comments || []).slice(0, 30),
              })),
              report,
            });
          }

          if (req.method === 'POST' && p === ROUTE + '/api/analyze') {
            const body = await readJson(req);
            const keywords = splitKeywords(body?.keywords);
            const mode = body?.mode === 'all' ? 'all' : 'any';
            const days = Number(body?.days) || 0;
            const state = store().read();
            const notes = filterNotes(state.notes, { keywords, mode, days, includeComments: true });
            const report = ruleReport(notes, keywords);
            const brief = buildBrief(notes, report, { perNote: 20, descChars: 260 });
            let analysis = null, modelError = null, model = null;
            if (body?.useModel !== false && notes.length) {
              try {
                const out = await runModel(ctx, llm(), read('provider'), read('model'), String(body?.instruction || ''), brief, null);
                analysis = out.text;
                model = { provider: out.provider, model: out.model };
              } catch (e) { modelError = e?.message || String(e); }
            }
            return sendJson(res, 200, { report, analysis, model, modelError, count: notes.length, brief: brief.slice(0, 4000) });
          }

          return sendJson(res, 404, { error: 'not found' });
        } catch (err) {
          return sendJson(res, 500, { error: err?.message || String(err) });
        }
      },
    }), 'xhs-insight: workbench route');
  });
}

/* ------------------------------------------------------------------ */
/* sync manager                                                        */
/* ------------------------------------------------------------------ */

function createSyncManager({ dataDir, store, getOptions, log }) {
  let session = null;
  let controller = null;
  const state = {
    phase: 'idle', message: '', progress: 0, total: 0, error: null,
    startedAt: null, finishedAt: null, saved: 0,
  };

  function status() { return { ...state }; }

  function start(overrides = {}) {
    if (state.phase === 'running') return { ok: false, reason: '已有同步任务在运行。' };
    const base = getOptions();
    const maxNotes = Math.min(Math.max(1, Number(overrides.maxNotes) || base.maxNotes), 500);
    const keywords = Array.isArray(overrides.keywords) ? overrides.keywords : [];
    const withComments = typeof overrides.withComments === 'boolean' ? overrides.withComments : base.withComments;

    state.phase = 'running';
    state.message = '正在启动浏览器…';
    state.progress = 0; state.total = 0; state.error = null;
    state.startedAt = new Date().toISOString(); state.finishedAt = null; state.saved = 0;
    state.matched = 0; state.eta = '';

    controller = new AbortController();
    const signal = controller.signal;

    (async () => {
      try {
        session = session && session.alive ? session : new XhsSession({
          profileDir: path.join(dataDir(), 'chrome-profile'),
          headless: base.headless,
          chromeLog: path.join(dataDir(), 'chrome.log'),
          noSandbox: process.env.XHS_CHROME_NO_SANDBOX === '1',
        });
        const pending = [];
        let userId = '';
        const flush = () => {
          if (!pending.length) return;
          try { store().merge({ userId, notes: pending.splice(0) }); } catch (e) { log?.warn?.('xhs-insight: 增量保存失败 %s', e?.message || e); }
        };

        const result = await session.sync({
          maxNotes, keywords, withComments, signal,
          onNote: async note => {
            pending.push(note);
            if (pending.length >= 5) flush();
            state.saved = store().read().notes.length;
          },
          onEvent: e => {
            if (e.type === 'login-required') { state.message = '等待你在浏览器窗口里登录…'; }
            else if (e.type === 'login-ok') { state.message = '登录成功，正在读取收藏…'; }
            else if (e.type === 'user') { userId = e.userId; state.message = `账号 ${e.userId}`; }
            else if (e.type === 'list') { state.total = e.count; state.message = `找到 ${e.count} 条收藏`; }
            else if (e.type === 'scroll') { state.message = `滚动加载中：${e.count} 条`; }
            else if (e.type === 'filter') {
              state.matched = e.matched;
              state.message = keywords.length
                ? `关键词命中 ${e.matched} / ${e.total} 条，本次读取 ${e.selected} 条`
                : `共 ${e.total} 条收藏，本次读取 ${e.selected} 条`;
            }
            else if (e.type === 'detail-start') { state.total = e.total; state.message = `读取详情 0 / ${e.total}`; }
            else if (e.type === 'note') {
              state.progress = e.index;
              const elapsed = (Date.now() - new Date(state.startedAt).getTime()) / 1000;
              const remain = e.total - e.index;
              // One sample is noise ("2 minutes" with one note left); wait for three.
              const eta = e.index >= 3 ? Math.round(elapsed / e.index * remain) : 0;
              state.eta = eta > 0 ? (eta >= 60 ? `${Math.ceil(eta / 60)} 分钟` : `${eta} 秒`) : '';
              state.message = `读取详情 ${e.index} / ${e.total}${state.eta ? ` · 预计还需 ${state.eta}` : ''}`;
            }
            else if (e.type === 'note-error') { state.message = `跳过一条：${e.message}`; }
          },
        });
        flush();
        const saved = store().merge(result);
        state.saved = saved.notes.length;
        state.phase = 'done';
        state.message = `完成：本次 ${result.notes.length} 条，库内 ${saved.notes.length} 条`;
      } catch (err) {
        if (signal.aborted) {
          state.phase = 'idle';
          state.message = '已停止';
        } else {
          state.phase = 'error';
          state.error = err?.message || String(err);
          state.message = '同步失败：' + state.error;
          log?.warn?.('xhs-insight sync failed: %s', state.error);
        }
      } finally {
        state.finishedAt = new Date().toISOString();
        controller = null;
      }
    })();

    return { ok: true, maxNotes, withComments, keywords };
  }

  function stop() {
    try { controller?.abort(); } catch { /* ignore */ }
    state.phase = 'idle';
    state.message = '已请求停止';
  }

  return { start, stop, status };
}

/* ------------------------------------------------------------------ */
/* model                                                               */
/* ------------------------------------------------------------------ */

async function pickRoute(ctx, llm, provider, model) {
  const usable = async (p, m) => {
    if (!p || !m) return false;
    try {
      const list = await llm.listModels(p);
      return Array.isArray(list) && list.some(x => x.id === m);
    } catch { return false; }
  };

  const wanted = { provider: String(provider || '').trim(), model: String(model || '').trim() };
  if (wanted.provider && wanted.model && await usable(wanted.provider, wanted.model)) return wanted;

  // Follow the model the user already picked in DSH: that is the "connected API".
  try {
    const adm = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null;
    const sel = adm?.currentSelection?.();
    if (sel?.provider && sel?.model && await usable(sel.provider, sel.model)) {
      return { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort };
    }
  } catch { /* fall through */ }

  // Otherwise the first provider that actually exposes models.
  const providers = llm.listProviders?.() || [];
  for (const p of providers) {
    try {
      const list = await llm.listModels(p.id);
      if (Array.isArray(list) && list.length) return { provider: p.id, model: list[0].id };
    } catch { /* next */ }
  }
  throw new Error('DSH 里没有可用模型：确认模型已接入并在设置里启用。');
}

/**
 * One model call, with the two failure modes we actually hit:
 * - `max-tokens` while still reasoning leaves `text` empty (the budget went to
 *   thinking); retry once with double the budget;
 * - a hard error surfaces the provider's message.
 */
async function callModel(llm, route, system, user, { maxTokens = 2400, signal } = {}) {
  let budget = maxTokens;
  let lastFinish = 'unknown';
  for (let attempt = 0; attempt < 3; attempt++) {
    const prepared = await llm.prepareCall(
      {
        provider: route.provider,
        model: route.model,
        maxTokens: budget,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      },
      signal || undefined,
    );
    let text = '';
    let finish = null;
    for await (const chunk of prepared.stream({
      ...prepared.config,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      signal: signal || undefined,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text;
      if (chunk.type === 'finish') finish = chunk.reason;
    }
    if (finish?.kind === 'error') throw new Error(finish.failure?.message || '模型调用失败');
    if (text.trim()) return { text: text.trim(), finish: finish?.kind || 'stop' };
    lastFinish = finish?.kind || 'empty';
    if (lastFinish !== 'max-tokens' || budget >= 12288) break;
    budget = Math.min(12288, budget * 2);
  }
  throw new Error(`模型返回为空（finish=${lastFinish}，预算 ${budget} tokens）。可以在设置里换一个更快的模型，或把分析范围改成「样本」。`);
}

/**
 * Hand the corpus to a *child agent* that has tools.
 *
 * The child inherits the parent's preset, so it can call `xhs_query` for the
 * data, search plugins, load a skill, or use web tools — which is the whole
 * point of this path. It costs a full agent loop, so it is opt-in.
 */
async function runAgentAnalysis(ctx, { instruction, keywords, days, mode, scopeNote, parent, signal, onProgress }) {
  const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined;
  if (!subagents) throw new Error('当前宿主没有 subagent 服务，无法启动分析子会话');
  if (!parent) throw new Error('没有可用的父会话：先在对话里调用一次 xhs_ 工具，或直接在对话里用 xhs_agent_analyze。');
  // The activation contract requires a real AbortSignal; an HTTP-triggered run
  // has no caller signal, so own one (and keep it so a later stop can abort).
  const owned = signal ? null : new AbortController();
  const runSignal = signal || owned.signal;

  const prompt = [
    '你在帮用户做「小红书收藏内容分析」。数据在本机插件 xhs-insight 里，你可以调用它注册的工具：',
    '- `xhs_query`：按关键词筛选已同步的收藏，返回明细（标题/作者/点赞/评论数/标签/正文摘要）与规则统计。',
    '- `xhs_status`：查看库里有条数、上次同步时间。',
    '',
    `当前筛选：关键词「${keywords.join(' / ') || '全部'}」，时间范围 ${days ? `最近 ${days} 天` : '不限'}，命中 ${scopeNote}`,
    '',
    '用户的分析要求：',
    String(instruction || '').trim() || '总结这批收藏的关注重点、消费偏好，以及值得回看的内容。',
    '',
    '做法：',
    '1. 先调用 xhs_query 取数（keywords 用上面的关键词，limit 可到 40）；需要更多样本就换关键词再查，按主题细分。',
    '2. 如果任务需要方法论、检索或外部信息，调用你可用的 skill / 工具，不要凭空猜。',
    '3. 输出中文 Markdown：直接给分析与证据（引用笔记标题），不要描述工具限制，也不要写代码。',
  ].join('\n');

  onProgress?.({ stage: 'agent', index: 1, total: 1 });
  const activation = await subagents.startActivation({
    provider: 'spawn',
    label: 'xhs-insight 分析',
    parent,
    delivery: 'caller',
    signal: runSignal,
    prompt: [{ type: 'text', text: prompt }],
  });
  const result = await activation.result;
  const text = (result.output || [])
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
    .trim();
  if (!text) throw new Error(`子会话没有产出（${result.stopReason}${result.diagnostic ? '：' + result.diagnostic : ''}）`);
  if (result.stopReason !== 'completed' && result.stopReason !== 'max-tokens') {
    throw new Error(`子会话未正常完成（${result.stopReason}）：${text.slice(0, 200)}`);
  }
  return { text, provider: 'subagent', model: 'spawn', batches: 0 };
}

const DIGEST_SYSTEM = [
  '你是资料整理员。用户会给你一批小红书收藏笔记，以及最终的分析要求。',
  '你的任务不是写分析，而是把与要求相关的信息压成条目，供后续汇总。',
  '每条笔记一行，不超过 40 字：标题｜核心观点或情绪｜关键数字。',
  '每批最多写 12 行，只保留与要求最相关的；宁少勿滥。',
  '不要导语，不要评价，不要合并不同笔记。',
].join('\n');

/** Run async jobs with a small concurrency cap, preserving input order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Analyse the corpus.
 * - `mode: 'sample'` sends the compact brief (20 notes) — fast, one call.
 * - `mode: 'full'` maps every note into short per-batch digests (3 at a time),
 *   then reduces them with the rule stats. One bad batch is skipped, not fatal.
 */
async function runAnalysis(ctx, llm, opts) {
  const { notes, report, instruction, mode = 'sample', signal, onProgress } = opts;
  if (!llm) throw new Error('当前宿主没有可用的模型服务');
  if (!notes.length) throw new Error('筛选后没有笔记');
  const route = await pickRoute(ctx, llm, String(opts.provider || ''), String(opts.model || ''));
  const ask = String(instruction || '').trim() || '总结这批收藏反映出的关注重点、消费偏好，以及值得回看的内容。';

  let body;
  let batchCount = 0;
  if (mode === 'full') {
    const blocks = notes.map(n => {
      const desc = String(n.desc || '').replace(/\s+/g, ' ').slice(0, 480);
      const tags = (n.tags || []).slice(0, 6).join(' ');
      const cs = (n.comments || []).slice(0, 4).map(c => String(c.content || '').slice(0, 70)).join(' / ');
      return `【${n.title || '(无标题)'}】@${n.author || ''} 赞${n.likes} 评${n.commentsCount ?? 0}\n${tags}\n${desc}${cs ? `\n评论：${cs}` : ''}`;
    });
    const budget = 7000;
    const batches = [];
    let cur = [], size = 0;
    for (const b of blocks) {
      if (size + b.length > budget && cur.length) { batches.push(cur); cur = []; size = 0; }
      cur.push(b); size += b.length + 2;
    }
    if (cur.length) batches.push(cur);
    batchCount = batches.length;

    let done = 0;
    const totalSteps = batches.length + 1;
    onProgress?.({ stage: 'digest', index: 0, total: totalSteps });

    // A batch that comes back empty is split in half and retried, so one bad
    // call degrades to two smaller ones instead of a hole in the coverage.
    const digestBatch = async (batch, i, depth = 0) => {
      try {
        const out = await callModel(llm, route, DIGEST_SYSTEM,
          `分析要求：${ask}\n\n第 ${i + 1}/${batches.length} 批，共 ${batch.length} 条：\n\n${batch.join('\n\n')}`,
          { maxTokens: 1100, signal });
        return out.text.slice(0, 800);
      } catch (e) {
        if (depth < 2 && batch.length > 4) {
          const mid = Math.ceil(batch.length / 2);
          const a = await digestBatch(batch.slice(0, mid), i, depth + 1);
          const b = await digestBatch(batch.slice(mid), i, depth + 1);
          return `${a}\n${b}`;
        }
        return `（第 ${i + 1} 批未能整理：${e?.message || e}）`;
      }
    };

    const digests = await mapLimit(batches, 3, async (batch, i) => {
      try {
        return await digestBatch(batch, i);
      } finally {
        done += 1;
        onProgress?.({ stage: 'digest', index: done, total: totalSteps });
      }
    });

    onProgress?.({ stage: 'reduce', index: totalSteps, total: totalSteps });
    const stats = buildBrief(notes, report, { perNote: 0 });
    // The reduce prompt must stay small: long digests push the model into
    // spending the whole budget on reasoning and returning no text.
    let digestText = digests.join('\n');
    const MAX_DIGEST = 12000;
    if (digestText.length > MAX_DIGEST) digestText = digestText.slice(0, MAX_DIGEST) + '\n…（后续摘要因长度截断）';
    body = [
      `规则统计：\n${stats}`,
      `覆盖范围：全部 ${notes.length} 条笔记分成 ${batches.length} 批逐条整理（3 路并发）。`,
      `各批摘要：\n${digestText}`,
    ].join('\n\n');
  } else {
    body = buildBrief(notes, report, { perNote: 20, descChars: 260 });
    onProgress?.({ stage: 'sample', index: 1, total: 1 });
  }

  const prompt = [
    '（说明：你没有工具与网络，以下材料是全部依据；不要描述这一点，直接给分析。）',
    `分析要求：\n${ask}`,
    `材料：\n${body}`,
  ].join('\n\n');
  const out = await callModel(llm, route, SYSTEM, prompt, { maxTokens: mode === 'full' ? 6000 : 2400, signal });
  return { text: out.text, provider: route.provider, model: route.model, batches: batchCount };
}

/* ------------------------------------------------------------------ */
