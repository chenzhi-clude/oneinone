import type {
  DiagnosticEntry,
  DigestItem,
  PluginConfig,
  StorageBackend,
  TaskItem,
  TaskKind,
  TriageMode
} from '../types.ts';

export const STORAGE_KEYS = {
  config: 'oneinone:config',
  tasks: 'oneinone:tasks',
  digests: 'oneinone:digests',
  dedupe: 'oneinone:dedupe',
  diagnostics: 'oneinone:diagnostics',
  autoReplyLedger: 'oneinone:auto-reply-ledger'
} as const;

export const STORAGE_LIMITS = {
  maxTasks: 100,
  maxDigests: 100,
  maxDiagnostics: 50,
  maxDedupeKeys: 2000,
  maxTextSnippet: 1600
} as const;

export function redactSecrets(input: string): string {
  if (!input) return '';
  return input
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_\-]{12,}/g, 'sk-[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*([:=])\s*["']?([^\s"',;}{]{6,})/gi, '$1$2[REDACTED]')
    .replace(/\/(Users|home)\/[^/\s"']+/g, '/$1/[USER]');
}

export function truncateText(input: string, maxLen: number = STORAGE_LIMITS.maxTextSnippet): string {
  if (input.length <= maxLen) return input;
  return `${input.slice(0, maxLen - 1)}…`;
}

export function createDefaultConfig(): PluginConfig {
  return {
    dwsPath: 'dws',
    dwsProfile: '',
    orcaCliPath: 'orca',
    listenDirect: true,
    listenGroup: true,
    debounceSec: 15,
    maxWaitSec: 60,
    autoStartListener: false,
    enableReadOnlyGuardrail: true,
    triageMode: 'orca-agent',
    triageOrcaAgent: 'claude',
    triageOrcaModel: '',
    triageWorkspaceId: '',
    enableScreenshotDownload: true,
    maxImagesPerBatch: 6,
    triageBaseUrl: 'https://api.deepseek.com/v1',
    triageModel: 'deepseek-chat',
    meContext: [
      '我是负责研发交付与日常线上保障的工程师/负责人。',
      '重点关注：数据核查与对账、线上异常/Bug 修复、明确的项目功能开发、以及需要执行的运维或协同操作。',
      '忽略：闲聊、表情刷屏、与我无关的纯粹“收到/好的”。'
    ].join('\n'),
    ignoreConversations: [],
    ignoreSenders: [],
    replyCooldownSec: 60,
    dailyAutoReplyLimit: 20,
    routes: {
      'data-check': {
        kind: 'data-check',
        enabled: true,
        agent: 'claude',
        workspaceId: '',
        defaultProjectId: '',
        defaultRisk: 'L2_CONFIRM_REPLY',
        extraPrompt: '严格只读核查数据、日志或报表，给出明确口径、差异数据与查询依据；禁止执行任何写入、删除或变更操作。'
      },
      'ops-action': {
        kind: 'ops-action',
        enabled: true,
        agent: 'claude',
        workspaceId: '',
        defaultProjectId: '',
        defaultRisk: 'L3_CONFIRM_EXEC',
        extraPrompt: '先输出清晰的执行计划与回滚方式（优先 --dry-run），未经人工批准不得执行实际变更动作。'
      },
      'dev-feature': {
        kind: 'dev-feature',
        enabled: true,
        agent: 'codex',
        workspaceId: '',
        defaultProjectId: '',
        defaultRisk: 'L2_CONFIRM_REPLY',
        extraPrompt: '在独立 git worktree 分支中完成实现与测试，总结改动文件、验证结果及建议回复；禁止强推主分支。'
      },
      'bug-fix': {
        kind: 'bug-fix',
        enabled: true,
        agent: 'claude',
        workspaceId: '',
        defaultProjectId: '',
        defaultRisk: 'L2_CONFIRM_REPLY',
        extraPrompt: '先复现并定位根因，再在独立 git worktree 中修复并运行相关测试，输出根因、修复说明及验证证据。'
      }
    },
    projectAliases: []
  };
}

const VALID_TRIAGE_MODES = new Set<TriageMode>(['orca-agent', 'openai-api', 'heuristic']);

export function mergeConfig(base: PluginConfig, patch: Partial<PluginConfig>): PluginConfig {
  const routes = { ...base.routes };
  if (patch.routes) {
    const kinds: TaskKind[] = ['data-check', 'ops-action', 'dev-feature', 'bug-fix'];
    for (const k of kinds) {
      if (patch.routes[k]) {
        routes[k] = { ...base.routes[k], ...patch.routes[k], kind: k };
      }
    }
  }
  const rawMode = patch.triageMode ?? base.triageMode;
  const triageMode: TriageMode = VALID_TRIAGE_MODES.has(rawMode) ? rawMode : 'orca-agent';
  return {
    ...base,
    ...patch,
    triageMode,
    triageOrcaAgent: String(patch.triageOrcaAgent ?? base.triageOrcaAgent).trim(),
    triageOrcaModel: String(patch.triageOrcaModel ?? base.triageOrcaModel).trim(),
    triageWorkspaceId: String(patch.triageWorkspaceId ?? base.triageWorkspaceId).trim(),
    enableScreenshotDownload: Boolean(patch.enableScreenshotDownload ?? base.enableScreenshotDownload),
    maxImagesPerBatch: Math.max(1, Math.min(12, Number(patch.maxImagesPerBatch ?? base.maxImagesPerBatch) || 6)),
    debounceSec: Math.max(2, Math.min(120, Number(patch.debounceSec ?? base.debounceSec) || base.debounceSec)),
    maxWaitSec: Math.max(10, Math.min(300, Number(patch.maxWaitSec ?? base.maxWaitSec) || base.maxWaitSec)),
    replyCooldownSec: Math.max(0, Math.min(86400, Number(patch.replyCooldownSec ?? base.replyCooldownSec) || 0)),
    dailyAutoReplyLimit: Math.max(0, Math.min(1000, Number(patch.dailyAutoReplyLimit ?? base.dailyAutoReplyLimit) || 0)),
    ignoreConversations: Array.isArray(patch.ignoreConversations)
      ? patch.ignoreConversations.map(s => String(s).trim()).filter(Boolean)
      : base.ignoreConversations,
    ignoreSenders: Array.isArray(patch.ignoreSenders)
      ? patch.ignoreSenders.map(s => String(s).trim()).filter(Boolean)
      : base.ignoreSenders,
    projectAliases: Array.isArray(patch.projectAliases)
      ? patch.projectAliases
          .filter(a => a && String(a.keyword || '').trim() && String(a.projectId || '').trim())
          .map(a => ({
            keyword: String(a.keyword).trim(),
            projectId: String(a.projectId).trim(),
            projectName: String(a.projectName || a.projectId).trim()
          }))
      : base.projectAliases,
    routes
  };
}

export class MemoryStorageBackend implements StorageBackend {
  private readonly map = new Map<string, unknown>();

  async get(key: string): Promise<unknown> {
    if (!this.map.has(key)) return null;
    const raw = this.map.get(key);
    return structuredClone(raw);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

export interface AutoReplyLedger {
  date: string;
  count: number;
  lastByConversation: Record<string, number>;
}

function todayKey(ts: number = Date.now()): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export class PluginStore {
  private readonly backend: StorageBackend;

  constructor(backend: StorageBackend) {
    this.backend = backend;
  }

  async loadConfig(): Promise<PluginConfig> {
    const raw = await this.backend.get(STORAGE_KEYS.config);
    const defaults = createDefaultConfig();
    if (!raw || typeof raw !== 'object') return defaults;
    return mergeConfig(defaults, raw as Partial<PluginConfig>);
  }

  async saveConfig(config: PluginConfig): Promise<void> {
    await this.backend.set(STORAGE_KEYS.config, config);
  }

  async loadTasks(): Promise<TaskItem[]> {
    const raw = await this.backend.get(STORAGE_KEYS.tasks);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, STORAGE_LIMITS.maxTasks) as TaskItem[];
  }

  async saveTasks(tasks: TaskItem[]): Promise<void> {
    const trimmed = tasks.slice(0, STORAGE_LIMITS.maxTasks).map(t => {
      const terminal = t.status === 'completed' || t.status === 'rejected' || t.status === 'failed';
      if (!terminal) return t;
      return {
        ...t,
        sourceText: truncateText(t.sourceText, 600),
        outputSummary: t.outputSummary ? truncateText(t.outputSummary, 800) : undefined,
        replyDraft: t.replyDraft ? truncateText(t.replyDraft, 800) : undefined
      };
    });
    await this.backend.set(STORAGE_KEYS.tasks, trimmed);
  }

  async loadDigests(): Promise<DigestItem[]> {
    const raw = await this.backend.get(STORAGE_KEYS.digests);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, STORAGE_LIMITS.maxDigests) as DigestItem[];
  }

  async saveDigests(digests: DigestItem[]): Promise<void> {
    await this.backend.set(STORAGE_KEYS.digests, digests.slice(0, STORAGE_LIMITS.maxDigests));
  }

  async loadDiagnostics(): Promise<DiagnosticEntry[]> {
    const raw = await this.backend.get(STORAGE_KEYS.diagnostics);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, STORAGE_LIMITS.maxDiagnostics) as DiagnosticEntry[];
  }

  async saveDiagnostics(entries: DiagnosticEntry[]): Promise<void> {
    const sanitized = entries.slice(0, STORAGE_LIMITS.maxDiagnostics).map(e => ({
      ...e,
      message: truncateText(redactSecrets(e.message), 500)
    }));
    await this.backend.set(STORAGE_KEYS.diagnostics, sanitized);
  }

  async loadDedupeKeys(): Promise<string[]> {
    const raw = await this.backend.get(STORAGE_KEYS.dedupe);
    if (!Array.isArray(raw)) return [];
    return raw.slice(-STORAGE_LIMITS.maxDedupeKeys).map(String);
  }

  async saveDedupeKeys(keys: string[]): Promise<void> {
    await this.backend.set(STORAGE_KEYS.dedupe, keys.slice(-STORAGE_LIMITS.maxDedupeKeys));
  }

  async loadAutoReplyLedger(nowMs: number = Date.now()): Promise<AutoReplyLedger> {
    const key = todayKey(nowMs);
    const raw = await this.backend.get(STORAGE_KEYS.autoReplyLedger);
    if (!raw || typeof raw !== 'object') {
      return { date: key, count: 0, lastByConversation: {} };
    }
    const ledger = raw as AutoReplyLedger;
    if (ledger.date !== key) {
      return { date: key, count: 0, lastByConversation: ledger.lastByConversation ?? {} };
    }
    return {
      date: key,
      count: Number(ledger.count) || 0,
      lastByConversation: ledger.lastByConversation ?? {}
    };
  }

  async saveAutoReplyLedger(ledger: AutoReplyLedger): Promise<void> {
    await this.backend.set(STORAGE_KEYS.autoReplyLedger, ledger);
  }
}
