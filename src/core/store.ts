import { randomBytes } from 'node:crypto';
import type {
  BotChatMode,
  DiagnosticEntry,
  DingTalkDeliveryRecord,
  PendingReplyDraft,
  PluginConfig,
  ReplyMode,
  StorageBackend
} from '../types.ts';

export const STORAGE_KEYS = {
  config: 'oneinone:v2:config',
  deliveries: 'oneinone:v2:deliveries',
  drafts: 'oneinone:v2:drafts',
  dedupe: 'oneinone:v2:dedupe',
  diagnostics: 'oneinone:v2:diagnostics',
  chatMap: 'oneinone:v2:chat-map',
  mcpToken: 'oneinone:v2:mcp-token'
} as const;

export const STORAGE_LIMITS = {
  maxDeliveries: 50,
  maxDrafts: 50,
  maxDiagnostics: 50,
  maxDedupeKeys: 2000,
  maxChatMapEntries: 200,
  maxTextSnippet: 1600
} as const;

export function toJsonSafe<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isConsentOrCancelError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (code === 'consent_required' || code === 'cancelled') return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /plugin is not enabled with current consent|consent_required|\bcancelled\b/i.test(msg);
}

export function redactSecrets(input: string): string {
  if (!input) return '';
  return input
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_\-]{12,}/g, 'sk-[REDACTED]')
    .replace(/\/mcp\/[A-Za-z0-9_-]{12,}/g, '/mcp/[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*([:=])\s*["']?([^\s"',;}{]{6,})/gi, '$1$2[REDACTED]')
    .replace(/\/(Users|home)\/[^/\s"']+/g, '/$1/[USER]')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, 'C:\\Users\\[USER]');
}

export function truncateText(input: string, maxLen: number = STORAGE_LIMITS.maxTextSnippet): string {
  if (input.length <= maxLen) return input;
  return `${input.slice(0, maxLen - 1)}…`;
}

export function createDefaultConfig(): PluginConfig {
  return {
    targetBot: '',
    replyMode: 'confirm',
    chatMode: 'home',
    listenDirect: true,
    listenGroup: true,
    enableScreenshotDownload: true,
    maxImagesPerBatch: 6,
    debounceSec: 8,
    autoStart: false,
    dwsPath: '',
    dwsProfile: '',
    orcaCliPath: '',
    mcpPort: 19831,
    ignoreConversations: [],
    ignoreSenders: []
  };
}

const VALID_REPLY_MODES = new Set<ReplyMode>(['confirm', 'auto']);
const VALID_CHAT_MODES = new Set<BotChatMode>(['home', 'per-chat']);

export function mergeConfig(base: PluginConfig, patch: Partial<PluginConfig>): PluginConfig {
  const rawReplyMode = patch.replyMode ?? base.replyMode;
  const replyMode: ReplyMode = VALID_REPLY_MODES.has(rawReplyMode) ? rawReplyMode : 'confirm';
  const rawChatMode = patch.chatMode ?? base.chatMode;
  const chatMode: BotChatMode = VALID_CHAT_MODES.has(rawChatMode) ? rawChatMode : 'home';
  const rawPort = patch.mcpPort !== undefined ? Number(patch.mcpPort) : base.mcpPort;
  const mcpPort = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : base.mcpPort;
  const rawDebounce = patch.debounceSec !== undefined ? Number(patch.debounceSec) : base.debounceSec;
  const debounceSec = Number.isFinite(rawDebounce) ? Math.max(2, Math.min(120, Math.round(rawDebounce))) : base.debounceSec;
  const rawMaxImages = patch.maxImagesPerBatch !== undefined ? Number(patch.maxImagesPerBatch) : base.maxImagesPerBatch;
  const maxImagesPerBatch = Number.isFinite(rawMaxImages) ? Math.max(1, Math.min(12, Math.round(rawMaxImages))) : base.maxImagesPerBatch;

  return {
    ...base,
    ...patch,
    targetBot: String(patch.targetBot ?? base.targetBot).trim(),
    replyMode,
    chatMode,
    listenDirect: Boolean(patch.listenDirect ?? base.listenDirect),
    listenGroup: Boolean(patch.listenGroup ?? base.listenGroup),
    enableScreenshotDownload: Boolean(patch.enableScreenshotDownload ?? base.enableScreenshotDownload),
    maxImagesPerBatch,
    debounceSec,
    autoStart: Boolean(patch.autoStart ?? base.autoStart),
    dwsPath: String(patch.dwsPath ?? base.dwsPath).trim(),
    dwsProfile: String(patch.dwsProfile ?? base.dwsProfile).trim(),
    orcaCliPath: String(patch.orcaCliPath ?? base.orcaCliPath).trim(),
    mcpPort,
    ignoreConversations: Array.isArray(patch.ignoreConversations)
      ? patch.ignoreConversations.map(s => String(s).trim()).filter(Boolean)
      : base.ignoreConversations,
    ignoreSenders: Array.isArray(patch.ignoreSenders)
      ? patch.ignoreSenders.map(s => String(s).trim()).filter(Boolean)
      : base.ignoreSenders
  };
}

export class MemoryStorageBackend implements StorageBackend {
  private readonly map = new Map<string, unknown>();

  async get(key: string): Promise<unknown> {
    if (!this.map.has(key)) return null;
    return structuredClone(this.map.get(key));
  }

  async set(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(toJsonSafe(value)));
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

export class PluginStore {
  private readonly backend: StorageBackend;

  constructor(backend: StorageBackend) {
    this.backend = backend;
  }

  private async safeGet(key: string): Promise<unknown> {
    try {
      return await this.backend.get(key);
    } catch (err) {
      if (isConsentOrCancelError(err)) return null;
      return null;
    }
  }

  private async safeSet(key: string, value: unknown): Promise<void> {
    try {
      await this.backend.set(key, toJsonSafe(value));
    } catch (err) {
      if (isConsentOrCancelError(err)) return;
      throw err;
    }
  }

  async loadConfig(): Promise<PluginConfig> {
    const raw = await this.safeGet(STORAGE_KEYS.config);
    const defaults = createDefaultConfig();
    if (!raw || typeof raw !== 'object') return defaults;
    return mergeConfig(defaults, raw as Partial<PluginConfig>);
  }

  async saveConfig(config: PluginConfig): Promise<void> {
    await this.safeSet(STORAGE_KEYS.config, config);
  }

  async loadDeliveries(): Promise<DingTalkDeliveryRecord[]> {
    const raw = await this.safeGet(STORAGE_KEYS.deliveries);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, STORAGE_LIMITS.maxDeliveries) as DingTalkDeliveryRecord[];
  }

  async saveDeliveries(deliveries: DingTalkDeliveryRecord[]): Promise<void> {
    const trimmed = deliveries.slice(0, STORAGE_LIMITS.maxDeliveries).map(d => ({
      ...d,
      content: truncateText(d.content, 600),
      error: d.error ? truncateText(redactSecrets(d.error), 300) : undefined
    }));
    await this.safeSet(STORAGE_KEYS.deliveries, trimmed);
  }

  async loadDrafts(): Promise<PendingReplyDraft[]> {
    const raw = await this.safeGet(STORAGE_KEYS.drafts);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, STORAGE_LIMITS.maxDrafts) as PendingReplyDraft[];
  }

  async saveDrafts(drafts: PendingReplyDraft[]): Promise<void> {
    const trimmed = drafts.slice(0, STORAGE_LIMITS.maxDrafts).map(d => ({
      ...d,
      markdown: truncateText(d.markdown, 2000),
      error: d.error ? truncateText(redactSecrets(d.error), 300) : undefined
    }));
    await this.safeSet(STORAGE_KEYS.drafts, trimmed);
  }

  async loadDiagnostics(): Promise<DiagnosticEntry[]> {
    const raw = await this.safeGet(STORAGE_KEYS.diagnostics);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, STORAGE_LIMITS.maxDiagnostics) as DiagnosticEntry[];
  }

  async saveDiagnostics(entries: DiagnosticEntry[]): Promise<void> {
    const sanitized = entries.slice(0, STORAGE_LIMITS.maxDiagnostics).map(e => ({
      ...e,
      message: truncateText(redactSecrets(e.message), 500)
    }));
    await this.safeSet(STORAGE_KEYS.diagnostics, sanitized);
  }

  async loadDedupeKeys(): Promise<string[]> {
    const raw = await this.safeGet(STORAGE_KEYS.dedupe);
    if (!Array.isArray(raw)) return [];
    return raw.filter((k): k is string => typeof k === 'string').slice(-STORAGE_LIMITS.maxDedupeKeys);
  }

  async saveDedupeKeys(keys: string[]): Promise<void> {
    await this.safeSet(STORAGE_KEYS.dedupe, keys.slice(-STORAGE_LIMITS.maxDedupeKeys));
  }

  async loadChatMap(): Promise<Record<string, string>> {
    const raw = await this.safeGet(STORAGE_KEYS.chatMap);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    const entries = Object.entries(raw as Record<string, unknown>).slice(-STORAGE_LIMITS.maxChatMapEntries);
    for (const [k, v] of entries) {
      if (typeof k === 'string' && k && typeof v === 'string' && v) {
        out[k] = v;
      }
    }
    return out;
  }

  async saveChatMap(map: Record<string, string>): Promise<void> {
    const trimmed: Record<string, string> = {};
    for (const [k, v] of Object.entries(map).slice(-STORAGE_LIMITS.maxChatMapEntries)) {
      if (k && v) trimmed[k] = v;
    }
    await this.safeSet(STORAGE_KEYS.chatMap, trimmed);
  }

  async loadOrCreateMcpToken(): Promise<string> {
    const raw = await this.safeGet(STORAGE_KEYS.mcpToken);
    if (typeof raw === 'string' && raw.length >= 16) return raw;
    const token = randomBytes(18).toString('base64url');
    await this.safeSet(STORAGE_KEYS.mcpToken, token);
    return token;
  }
}
