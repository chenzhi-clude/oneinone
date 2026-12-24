import type {
  MessageBatch,
  OrcaProjectInfo,
  PluginConfig,
  RiskLevel,
  TaskKind,
  TriageDecision,
  TriageTaskSpec
} from '../types.ts';
import { redactSecrets } from '../core/store.ts';
import { OrcaAgentTriageRunner } from './orca-triage.ts';

const VALID_KINDS = new Set<TaskKind>(['data-check', 'ops-action', 'dev-feature', 'bug-fix']);
const VALID_RISKS = new Set<RiskLevel>(['L1_AUTO', 'L2_CONFIRM_REPLY', 'L3_CONFIRM_EXEC']);

const BUG_RE = /(?:bug|报错|异常|崩溃|失败|500|502|503|504|超时|修复|排查|线上问题|挂了|堆栈|exception|error|crash|panic)/i;
const DATA_RE = /(?:核查|核对|查一下数据|查数据|对账|统计|报表|指标|\bpv\b|\buv\b|\bsql\b|订单数|差多少|数据不对|查下.*数|盘点)/i;
const OPS_RE = /(?:重启|部署|发布|执行|跑一下脚本|脚本|导出|清理|扩容|回滚|同步一下|操作|开关|配置变更|restart|deploy|rollback)/i;
const DEV_RE = /(?:开发|新增|加一个|需求|做个|实现|改造|优化|重构|接入|新项目|功能|接口开发|加个)/i;

const CASUAL_RE = /(?:中午吃什么|晚饭吃|吃啥|周末去哪|早安|晚安|下班了吗|天气真好|打游戏|奶茶|咖啡)/i;
const DIGEST_RE = /(?:同步一下.*(?:放假|团建|搬家|排班)|通知[：:].*(?:放假|团建|会议改期|维护预告)|fyi)/i;

function matchProjectHint(text: string, config: PluginConfig, projects: OrcaProjectInfo[]): string {
  const lower = text.toLowerCase();
  for (const alias of config.projectAliases) {
    if (lower.includes(alias.keyword.toLowerCase())) {
      return alias.projectName || alias.keyword;
    }
  }
  for (const proj of projects) {
    if (proj.name && proj.name.length >= 2 && lower.includes(proj.name.toLowerCase())) {
      return proj.name;
    }
  }
  const repoMatch = text.match(/([a-zA-Z0-9_-]+(?:-[a-zA-Z0-9_-]+)+(?:\/[a-zA-Z0-9_-]+)?)/);
  return repoMatch ? repoMatch[1] : '';
}

const STRONG_DEV_RE = /(?:开发|新增|加一个|做个|实现|新项目|功能|接口开发|加个)/i;

function classifyClause(clause: string): TaskKind | null {
  const bugHit = BUG_RE.test(clause);
  const dataHit = DATA_RE.test(clause);
  const opsHit = OPS_RE.test(clause);
  const devHit = DEV_RE.test(clause);
  const strongDevHit = STRONG_DEV_RE.test(clause);

  if (bugHit && !dataHit && !opsHit) return 'bug-fix';
  if (dataHit && !bugHit) return 'data-check';
  if (strongDevHit && !bugHit) return 'dev-feature';
  if (opsHit) return 'ops-action';
  if (bugHit) return 'bug-fix';
  if (devHit) return 'dev-feature';
  if (dataHit) return 'data-check';
  return null;
}

function splitClauses(text: string): string[] {
  const raw = text
    .split(/(?:\n+|；|;|(?:^|[\s，,])(?:另外|顺便|还有|同时|并且)[，,\s]*|(?:\d+[\.、)]\s+))/g)
    .map(s => s.replace(/^\[[^\]]+\]\s*/, '').trim())
    .filter(s => s.length >= 4);
  if (raw.length === 0) return [text.trim()];
  return raw;
}

function makeTitle(clause: string, kind: TaskKind): string {
  const cleaned = clause.replace(/^(?:麻烦|请|帮忙|帮我|能不能|可以|急|紧急)[，,\s]*/g, '').trim();
  const base = cleaned.length > 28 ? `${cleaned.slice(0, 27)}…` : cleaned;
  const labelMap: Record<TaskKind, string> = {
    'data-check': '数据核查',
    'ops-action': '操作执行',
    'dev-feature': '项目开发',
    'bug-fix': '修复 Bug'
  };
  return base || labelMap[kind];
}

export function heuristicTriage(
  batch: MessageBatch,
  config: PluginConfig,
  projects: OrcaProjectInfo[]
): TriageDecision {
  const rawLines = batch.messages.map(m => m.content).join('\n').trim();
  if (!rawLines) {
    return { action: 'ignore', reason: '空消息内容', tasks: [], engine: 'heuristic' };
  }

  if (DIGEST_RE.test(rawLines) && !BUG_RE.test(rawLines) && !DATA_RE.test(rawLines) && !DEV_RE.test(rawLines)) {
    return {
      action: 'digest',
      reason: '通知类信息，记入摘要不唤醒 Agent',
      digestNote: rawLines.slice(0, 160),
      tasks: [],
      engine: 'heuristic'
    };
  }

  const clauses = splitClauses(rawLines);
  const tasks: TriageTaskSpec[] = [];
  const seenKinds = new Set<string>();

  for (const clause of clauses) {
    const kind = classifyClause(clause);
    if (!kind) continue;
    const projectHint = matchProjectHint(clause, config, projects) || matchProjectHint(rawLines, config, projects);
    const dedupeKey = `${kind}:${clause.slice(0, 18)}`;
    if (seenKinds.has(dedupeKey)) continue;
    seenKinds.add(dedupeKey);

    const route = config.routes[kind];
    const riskLevel: RiskLevel =
      kind === 'ops-action' ? 'L3_CONFIRM_EXEC' : route ? route.defaultRisk : 'L2_CONFIRM_REPLY';

    tasks.push({
      kind,
      title: makeTitle(clause, kind),
      summary: clause,
      projectHint,
      riskLevel,
      ...(kind === 'ops-action'
        ? { executionPlan: `待审批执行计划：先确认目标与影响范围，再运行「${makeTitle(clause, kind)}」并检查回滚方案。` }
        : {})
    });
  }

  if (tasks.length > 0) {
    return {
      action: 'dispatch',
      reason: `启发式规则识别出 ${tasks.length} 项待办事务`,
      tasks,
      engine: 'heuristic'
    };
  }

  if (DIGEST_RE.test(rawLines)) {
    return {
      action: 'digest',
      reason: '通知类信息，记入摘要不唤醒 Agent',
      digestNote: rawLines.slice(0, 160),
      tasks: [],
      engine: 'heuristic'
    };
  }

  if (CASUAL_RE.test(rawLines)) {
    return {
      action: 'ignore',
      reason: '识别为日常闲聊',
      tasks: [],
      engine: 'heuristic'
    };
  }

  return {
    action: 'ignore',
    reason: '未检测到明确的数据核查/执行操作/开发/修 Bug 请求',
    tasks: [],
    engine: 'heuristic'
  };
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : trimmed;
}

function normalizeDecision(raw: unknown, config: PluginConfig, engine: 'orca-agent' | 'llm'): TriageDecision | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const action = obj.action;
  if (action !== 'ignore' && action !== 'digest' && action !== 'dispatch') return null;

  const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : 'LLM 分诊结果';
  const digestNote = typeof obj.digestNote === 'string' ? obj.digestNote.trim() : undefined;

  const rawTasks = Array.isArray(obj.tasks) ? obj.tasks : [];
  const tasks: TriageTaskSpec[] = [];
  for (const item of rawTasks.slice(0, 6)) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const kindRaw = String(t.kind || '').trim() as TaskKind;
    if (!VALID_KINDS.has(kindRaw)) continue;
    const title = String(t.title || '').trim();
    const summary = String(t.summary || title).trim();
    if (!title && !summary) continue;
    const riskRaw = String(t.riskLevel || '').trim() as RiskLevel;
    const riskLevel: RiskLevel = VALID_RISKS.has(riskRaw)
      ? riskRaw
      : config.routes[kindRaw]?.defaultRisk ?? (kindRaw === 'ops-action' ? 'L3_CONFIRM_EXEC' : 'L2_CONFIRM_REPLY');
    tasks.push({
      kind: kindRaw,
      title: title || summary.slice(0, 28),
      summary: summary || title,
      projectHint: String(t.projectHint || '').trim(),
      riskLevel: kindRaw === 'ops-action' && riskLevel === 'L1_AUTO' ? 'L3_CONFIRM_EXEC' : riskLevel,
      ...(typeof t.executionPlan === 'string' && t.executionPlan.trim()
        ? { executionPlan: t.executionPlan.trim() }
        : {}),
      ...(typeof t.suggestedReply === 'string' && t.suggestedReply.trim()
        ? { suggestedReply: t.suggestedReply.trim() }
        : {})
    });
  }

  if (action === 'dispatch' && tasks.length === 0) {
    return { action: 'ignore', reason: '分诊返回 dispatch 但无有效任务', tasks: [], engine };
  }

  return {
    action,
    reason,
    ...(digestNote ? { digestNote } : {}),
    tasks,
    engine
  };
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface TriageEngineDeps {
  fetchFn?: FetchLike;
  orcaTriageRunner?: OrcaAgentTriageRunner;
}

export interface TriageCallOptions {
  triageWorkspacePath?: string;
  defaultAgent?: string;
  forceHeuristic?: boolean;
  onWarn?: (msg: string) => void;
}

function buildTriagePrompts(
  batch: MessageBatch,
  config: PluginConfig,
  projects: OrcaProjectInfo[],
  forOrcaAgent: boolean
): { systemPrompt: string; userPrompt: string } {
  const projectNames = projects.map(p => p.name).slice(0, 20);
  const aliasText = config.projectAliases.map(a => `${a.keyword}→${a.projectName}`).join(', ');
  const contextText = batch.contextMessages
    .slice(-6)
    .map(m => `[${m.senderName}] ${m.content}`)
    .join('\n');
  const imageText =
    batch.images && batch.images.length > 0
      ? batch.images.map(img => `- ${img.localPath} (消息 ${img.messageId}, 来源 ${img.source})`).join('\n')
      : '';
  const imageErrText =
    batch.imageErrors && batch.imageErrors.length > 0
      ? batch.imageErrors.map(e => `- ${e}`).join('\n')
      : '';

  const systemLines = [
    '你是 oneinone 的钉钉事务分诊总管。阅读聚合后的钉钉消息，判断是否需要我采取行动。',
    '严格只输出一个 JSON 对象，不要包含任何额外文字。格式：',
    '{"action":"ignore|digest|dispatch","reason":"简短原因","digestNote":"仅 digest 时填写","tasks":[{"kind":"data-check|ops-action|dev-feature|bug-fix","title":"短标题","summary":"具体要求","projectHint":"涉及的仓库/项目名或空","riskLevel":"L1_AUTO|L2_CONFIRM_REPLY|L3_CONFIRM_EXEC","executionPlan":"ops-action 必填执行与回滚计划"}]}',
    '安全规则：ops-action 默认 L3_CONFIRM_EXEC；其余类型默认 L2_CONFIRM_REPLY。无明确行动诉求时输出 ignore。'
  ];
  if (forOrcaAgent) {
    systemLines.push('仅阅读上述消息与截图并直接输出一个严格 JSON 对象，禁止调用写入/执行类工具、禁止修改文件。');
  }

  const userPrompt = [
    `【我的职责偏好】\n${config.meContext || '无'}`,
    `【Orca 已知项目】${projectNames.length > 0 ? projectNames.join(', ') : '暂无'}`,
    aliasText ? `【项目别名】${aliasText}` : '',
    contextText ? `【近期上下文】\n${contextText}` : '',
    `【新消息批次 (${batch.scope === 'direct' ? '单聊' : '群聊'})】\n${batch.combinedText}`,
    imageText ? `【附带钉钉截图（可直接读取本机路径查看）】\n${imageText}` : '',
    imageErrText ? `【截图下载异常】\n${imageErrText}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt: systemLines.join('\n'), userPrompt };
}

export class TriageEngine {
  private readonly fetchFn: FetchLike;
  private readonly orcaTriageRunner: OrcaAgentTriageRunner;

  constructor(deps?: FetchLike | TriageEngineDeps) {
    if (typeof deps === 'function') {
      this.fetchFn = deps;
      this.orcaTriageRunner = new OrcaAgentTriageRunner();
    } else {
      this.fetchFn = deps?.fetchFn ?? globalThis.fetch.bind(globalThis);
      this.orcaTriageRunner = deps?.orcaTriageRunner ?? new OrcaAgentTriageRunner();
    }
  }

  resetOrcaSession(): void {
    this.orcaTriageRunner.resetSession();
  }

  async triage(
    batch: MessageBatch,
    config: PluginConfig,
    apiKey: string | null,
    projects: OrcaProjectInfo[],
    options?: ((msg: string) => void) | TriageCallOptions
  ): Promise<TriageDecision> {
    const opts: TriageCallOptions = typeof options === 'function' ? { onWarn: options } : (options ?? {});
    if (opts.forceHeuristic || config.triageMode === 'heuristic') {
      return heuristicTriage(batch, config, projects);
    }

    if (config.triageMode === 'orca-agent') {
      const { systemPrompt, userPrompt } = buildTriagePrompts(batch, config, projects, true);
      const agent = config.triageOrcaAgent || opts.defaultAgent || 'claude';
      try {
        const reply = await this.orcaTriageRunner.runPrompt({
          orcaCliPath: config.orcaCliPath || 'orca',
          agent,
          model: config.triageOrcaModel || undefined,
          workspacePath: opts.triageWorkspacePath || undefined,
          prompt: `${systemPrompt}\n\n${userPrompt}`,
          timeoutSec: 60
        });
        const parsed = JSON.parse(stripJsonFence(reply)) as unknown;
        const decision = normalizeDecision(parsed, config, 'orca-agent');
        if (!decision) throw new Error('Orca Agent 分诊 JSON 结构不合法');
        return decision;
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        opts.onWarn?.(`Orca Agent 分诊失败，已降级为启发式分诊: ${msg}`);
        return heuristicTriage(batch, config, projects);
      }
    }

    // openai-api mode
    if (!apiKey || !apiKey.trim() || !config.triageBaseUrl.trim()) {
      return heuristicTriage(batch, config, projects);
    }

    const baseUrl = config.triageBaseUrl.replace(/\/+$/, '');
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const { systemPrompt, userPrompt } = buildTriagePrompts(batch, config, projects, false);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const resp = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey.trim()}`
        },
        body: JSON.stringify({
          model: config.triageModel || 'deepseek-chat',
          temperature: 0.1,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ]
        }),
        signal: controller.signal
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content;
      if (!content) throw new Error('模型返回空内容');
      const parsed = JSON.parse(stripJsonFence(content)) as unknown;
      const decision = normalizeDecision(parsed, config, 'llm');
      if (!decision) throw new Error('分诊 JSON 结构不合法');
      return decision;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      opts.onWarn?.(`LLM 分诊失败，已降级为启发式分诊: ${msg}`);
      return heuristicTriage(batch, config, projects);
    } finally {
      clearTimeout(timer);
    }
  }
}
