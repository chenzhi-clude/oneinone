import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type {
  ChatScope,
  DiagnosticEntry,
  DingTalkDeliveryRecord,
  DingTalkImEvent,
  EngineStateSnapshot,
  EnvironmentStatus,
  ListenerRuntimeStatus,
  MessageBatch,
  OrcaWorkspaceInfo,
  OrcaWorkerApi,
  PendingReplyDraft,
  PluginConfig,
  StorageBackend
} from '../types.ts';
import {
  createDefaultConfig,
  isConsentOrCancelError,
  mergeConfig,
  PluginStore,
  redactSecrets,
  STORAGE_LIMITS,
  toJsonSafe,
  truncateText
} from './store.ts';
import { defaultExecFile, DwsClient, DwsListenerSupervisor, resolveDwsBinary, resolveOrcaBinary } from '../dws/client.ts';
import type { ExecFileFn } from '../dws/client.ts';
import { DwsMediaDownloader } from '../dws/media.ts';
import {
  buildDwsReplyArgs,
  formatDwsReplyRoute,
  isSelfSentEvent,
  looksLikeOpenDingTalkId
} from '../dws/parser.ts';
import type { DwsReplyTarget } from '../dws/parser.ts';
import { MessageDebouncer } from '../pipeline/debouncer.ts';
import {
  attachDingTalkToolToBot,
  deliverBatchToBot,
  discoverLocalOrcaBots,
  findBotHomeWorkspace,
  inspectBotDingTalkTool
} from '../orca/bot-bridge.ts';
import { DingTalkMcpServer } from '../mcp/server.ts';

export interface EngineOptions {
  orca: OrcaWorkerApi;
  storage: StorageBackend;
  dwsClient?: DwsClient;
  mediaDownloader?: DwsMediaDownloader;
  supervisor?: DwsListenerSupervisor;
  mcpServer?: DingTalkMcpServer;
  execFileFn?: ExecFileFn;
  botsDir?: string;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function batchHasImageSignals(batch: MessageBatch): boolean {
  for (const msg of batch.messages) {
    if (msg.hasImage || (msg.imageRefs && msg.imageRefs.length > 0)) return true;
    if (msg.quotedMessage && (msg.quotedMessage.hasImage || (msg.quotedMessage.imageRefs?.length ?? 0) > 0)) {
      return true;
    }
    if (msg.forwardMessages?.some(fw => fw.hasImage || (fw.imageRefs?.length ?? 0) > 0)) {
      return true;
    }
  }
  return false;
}

function extractTargetId(batch: MessageBatch): string {
  if (batch.scope === 'group') return batch.conversationId;
  if (batch.senderOpenDingtalkId && looksLikeOpenDingTalkId(batch.senderOpenDingtalkId)) {
    return batch.senderOpenDingtalkId;
  }
  return batch.conversationId || batch.senderUserId || batch.senderOpenDingtalkId;
}

function buildReplyTarget(
  scope: ChatScope,
  targetId: string,
  meta?: { conversationId?: string; openDingTalkId?: string; senderUserId?: string }
): DwsReplyTarget {
  if (scope === 'group') {
    return {
      scope: 'group',
      conversationId: meta?.conversationId || targetId,
      senderOpenDingtalkId: meta?.openDingTalkId,
      senderUserId: meta?.senderUserId
    };
  }
  const hasMeta = Boolean(meta?.conversationId || meta?.openDingTalkId || meta?.senderUserId);
  if (hasMeta) {
    return {
      scope: 'direct',
      conversationId: meta?.conversationId,
      senderOpenDingtalkId: meta?.openDingTalkId || (looksLikeOpenDingTalkId(targetId) ? targetId : undefined),
      senderUserId: meta?.senderUserId
    };
  }
  if (looksLikeOpenDingTalkId(targetId)) {
    return { scope: 'direct', senderOpenDingtalkId: targetId };
  }
  if (targetId.startsWith('cid')) {
    return { scope: 'direct', conversationId: targetId };
  }
  return { scope: 'direct', senderUserId: targetId };
}

function isSimulatedTarget(id: string): boolean {
  return id === 'cid_sim_test' || id === 'dm_sim_test' || id === 'sim_user_001';
}

export class OneInOneEngine {
  private readonly orca: OrcaWorkerApi;
  private readonly store: PluginStore;
  private readonly dwsClient: DwsClient;
  private readonly mediaDownloader: DwsMediaDownloader;
  private readonly supervisor: DwsListenerSupervisor;
  private readonly execFileFn: ExecFileFn;
  private readonly botsDir?: string;
  private mcpServer: DingTalkMcpServer | null = null;
  private readonly injectedMcpServer?: DingTalkMcpServer;
  private debouncer: MessageDebouncer;

  private config: PluginConfig = createDefaultConfig();
  private deliveries: DingTalkDeliveryRecord[] = [];
  private drafts: PendingReplyDraft[] = [];
  private diagnostics: DiagnosticEntry[] = [];
  private chatMap: Record<string, string> = {};
  private mcpToken = '';
  private initialized = false;
  private disposed = false;

  private env: EnvironmentStatus = {
    dwsFound: false,
    dwsResolvedPath: '',
    dwsProfiles: [],
    orcaCliResolvedPath: resolveOrcaBinary(''),
    bots: [],
    botToolState: 'unknown',
    mcpUrl: '',
    mcpRunning: false,
    checkedAt: 0
  };

  private listenerStatus: ListenerRuntimeStatus = {
    running: false,
    direct: { state: 'stopped', retriesUsed: 0 },
    group: { state: 'stopped', retriesUsed: 0 }
  };

  constructor(options: EngineOptions) {
    this.orca = options.orca;
    this.store = new PluginStore(options.storage);
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.botsDir = options.botsDir;
    this.dwsClient = options.dwsClient ?? new DwsClient(this.execFileFn);
    this.mediaDownloader = options.mediaDownloader ?? new DwsMediaDownloader({ execFileFn: this.execFileFn });
    this.injectedMcpServer = options.mcpServer;
    this.supervisor =
      options.supervisor ??
      new DwsListenerSupervisor({
        onEvent: ev => this.handleIncomingEvent(ev),
        onStatusChange: st => {
          this.listenerStatus = st;
          void this.updateStatusBar();
          this.emitState();
        },
        onLog: (level, message) => {
          void this.addDiagnostic(level, 'dws', message);
        }
      });
    this.debouncer = new MessageDebouncer({
      onBatch: batch => {
        void this.handleBatch(batch);
      },
      onFiltered: (ev, reason) => {
        void this.addDiagnostic('info', 'filter', `${reason}: [${ev.senderName}] ${truncateText(ev.content, 50)}`);
      }
    });
  }

  async init(settingsOverrides?: Partial<PluginConfig>): Promise<void> {
    if (this.initialized) return;
    this.config = await this.store.loadConfig();
    if (settingsOverrides) {
      this.config = mergeConfig(this.config, settingsOverrides);
    }
    this.deliveries = await this.store.loadDeliveries();
    this.drafts = await this.store.loadDrafts();
    this.diagnostics = await this.store.loadDiagnostics();
    this.chatMap = await this.store.loadChatMap();
    const dedupeKeys = await this.store.loadDedupeKeys();
    this.mcpToken = await this.store.loadOrCreateMcpToken();

    this.debouncer = new MessageDebouncer(
      {
        onBatch: batch => {
          void this.handleBatch(batch);
        },
        onFiltered: (ev, reason) => {
          void this.addDiagnostic('info', 'filter', `${reason}: [${ev.senderName}] ${truncateText(ev.content, 50)}`);
        }
      },
      dedupeKeys
    );

    await this.ensureMcpServer();
    this.initialized = true;
    void this.mediaDownloader.cleanupExpired();
    await this.updateStatusBar();
    this.emitState();
  }

  async bootstrapBackground(): Promise<void> {
    if (this.disposed) return;
    await this.refreshEnvironment();
    if (this.disposed) return;

    // Auto-heal stale loopback MCP URL (e.g., port changed after EADDRINUSE)
    if (this.config.targetBot && this.env.mcpRunning && this.env.botToolState === 'stale_url') {
      try {
        await attachDingTalkToolToBot(
          this.env.orcaCliResolvedPath,
          this.config.targetBot,
          this.env.mcpUrl,
          this.execFileFn
        );
        await this.addDiagnostic('info', 'bot', `已自动更新 Bot「${this.config.targetBot}」的 dingtalk MCP 地址`);
        await this.refreshEnvironment();
      } catch (err) {
        await this.addDiagnostic('warn', 'bot', `自动更新 dingtalk MCP 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (this.config.autoStart && this.config.targetBot && this.env.dwsFound && !this.listenerStatus.running) {
      await this.startListeners();
    }
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    this.debouncer.dispose();
    await this.supervisor.stop().catch(() => undefined);
    if (this.mcpServer && !this.injectedMcpServer) {
      await this.mcpServer.stop().catch(() => undefined);
    }
    this.mcpServer = null;
    // Intentionally ZERO orca.host.call(...) calls in shutdown so disabling/reloading never triggers consent errors.
  }

  getMcpUrl(): string {
    return this.mcpServer?.getUrl() ?? '';
  }

  getSnapshot(): EngineStateSnapshot {
    const pendingDrafts = this.drafts.filter(d => d.status === 'pending').length;
    return toJsonSafe({
      config: this.config,
      env: this.env,
      listener: this.listenerStatus,
      deliveries: this.deliveries,
      drafts: this.drafts,
      diagnostics: this.diagnostics,
      counts: {
        pendingDrafts,
        deliveries: this.deliveries.length
      }
    });
  }

  async refreshEnvironment(): Promise<EnvironmentStatus> {
    const resolvedDws = resolveDwsBinary(this.config.dwsPath);
    const orcaCli = resolveOrcaBinary(this.config.orcaCliPath);
    let dwsProfiles = this.env.dwsProfiles;
    let selfIdentity = this.env.selfIdentity;
    let dwsError: string | undefined;

    if (resolvedDws) {
      const health = await this.dwsClient.checkHealth(resolvedDws, this.config.dwsProfile);
      dwsProfiles = health.profiles;
      dwsError = health.ok ? health.error : health.error || 'dws 无法执行';
      const fetchedSelf = await this.dwsClient.getSelfIdentity(resolvedDws, this.config.dwsProfile);
      if (fetchedSelf) selfIdentity = fetchedSelf;
    } else {
      dwsProfiles = [];
      selfIdentity = undefined;
      dwsError = this.config.dwsPath
        ? `未找到指定的 dws 路径: ${this.config.dwsPath}`
        : '未检测到 dws CLI，请先安装并执行 dws auth login';
    }

    const bots = await discoverLocalOrcaBots({
      botsDir: this.botsDir,
      orcaCliPath: orcaCli,
      execFileFn: this.execFileFn
    });

    const mcpUrl = this.mcpServer?.getUrl() ?? '';
    const mcpRunning = Boolean(this.mcpServer?.isRunning());
    let botToolState: EnvironmentStatus['botToolState'] = 'not_attached';
    let botToolError: string | undefined;

    if (!this.config.targetBot) {
      botToolState = 'not_attached';
    } else {
      const inspected = await inspectBotDingTalkTool(orcaCli, this.config.targetBot, mcpUrl, this.execFileFn);
      botToolState = inspected.state;
      botToolError = inspected.error;
    }

    let botWorkspaceId: string | undefined;
    if (this.config.targetBot) {
      const targetMeta = bots.find(b => b.name.toLowerCase() === this.config.targetBot.toLowerCase());
      if (targetMeta) {
        const workspaces = await this.safeListWorkspaces();
        botWorkspaceId = findBotHomeWorkspace(workspaces, targetMeta.dirName)?.id;
      }
    }

    this.env = {
      dwsFound: Boolean(resolvedDws),
      dwsResolvedPath: resolvedDws ?? this.config.dwsPath,
      dwsProfiles,
      ...(selfIdentity ? { selfIdentity } : {}),
      ...(dwsError ? { dwsError } : {}),
      orcaCliResolvedPath: orcaCli,
      bots,
      botToolState,
      ...(botToolError ? { botToolError } : {}),
      mcpUrl,
      mcpRunning,
      ...(botWorkspaceId ? { botWorkspaceId } : {}),
      checkedAt: Date.now()
    };

    await this.updateStatusBar();
    this.emitState();
    return this.env;
  }

  async bindBot(botName: string): Promise<EngineStateSnapshot> {
    const trimmed = String(botName || '').trim();
    if (!trimmed) {
      throw new Error('请选择要接入的 Orca Bot');
    }
    this.config = mergeConfig(this.config, { targetBot: trimmed });
    await this.store.saveConfig(this.config);
    await this.syncHostSetting('targetBot', trimmed);

    const mcpUrl = await this.ensureMcpServer();
    const orcaCli = resolveOrcaBinary(this.config.orcaCliPath);
    const result = await attachDingTalkToolToBot(orcaCli, trimmed, mcpUrl, this.execFileFn);
    await this.addDiagnostic(
      'info',
      'bot',
      result.replaced
        ? `已更新并挂载 dingtalk MCP 工具到 Bot「${trimmed}」`
        : `已挂载 dingtalk MCP 工具到 Bot「${trimmed}」`
    );
    await this.refreshEnvironment();
    return this.getSnapshot();
  }

  async openBoundBot(): Promise<boolean> {
    if (!this.config.targetBot) {
      throw new Error('请先选择一个 Orca Bot');
    }
    let workspaceId = this.env.botWorkspaceId;
    if (!workspaceId) {
      await this.refreshEnvironment();
      workspaceId = this.env.botWorkspaceId;
    }
    if (!workspaceId || !this.orca.host.has('workspace.open')) {
      return false;
    }
    try {
      await this.orca.host.call('workspace.open', { workspaceId });
      return true;
    } catch (err) {
      if (isConsentOrCancelError(err)) return false;
      throw err;
    }
  }

  async updateConfig(patch: Partial<PluginConfig>): Promise<EngineStateSnapshot> {
    const prev = this.config;
    this.config = mergeConfig(this.config, patch);
    await this.store.saveConfig(this.config);

    if (patch.targetBot !== undefined && patch.targetBot !== prev.targetBot) {
      await this.syncHostSetting('targetBot', this.config.targetBot);
    }
    if (patch.replyMode !== undefined && patch.replyMode !== prev.replyMode) {
      await this.syncHostSetting('replyMode', this.config.replyMode);
    }
    if (patch.autoStart !== undefined && patch.autoStart !== prev.autoStart) {
      await this.syncHostSetting('autoStart', this.config.autoStart);
    }

    if (
      this.listenerStatus.running &&
      (prev.listenDirect !== this.config.listenDirect ||
        prev.listenGroup !== this.config.listenGroup ||
        prev.dwsPath !== this.config.dwsPath ||
        prev.dwsProfile !== this.config.dwsProfile)
    ) {
      await this.supervisor.stop();
      await this.startListeners();
    } else if (prev.targetBot !== this.config.targetBot || prev.dwsPath !== this.config.dwsPath || prev.orcaCliPath !== this.config.orcaCliPath) {
      await this.refreshEnvironment();
    } else {
      await this.updateStatusBar();
      this.emitState();
    }
    return this.getSnapshot();
  }

  async startListeners(): Promise<ListenerRuntimeStatus> {
    if (!this.config.targetBot) {
      await this.addDiagnostic('warn', 'listener', '启动失败：请先在第 2 步选择并接入一个 Orca Bot');
      return this.listenerStatus;
    }
    const resolvedDws = resolveDwsBinary(this.config.dwsPath);
    if (!resolvedDws) {
      await this.addDiagnostic('error', 'listener', '启动失败：未检测到 dws CLI，请先安装并登录 dws');
      return this.listenerStatus;
    }
    if (!this.config.listenDirect && !this.config.listenGroup) {
      await this.addDiagnostic('warn', 'listener', '启动失败：请至少勾选单聊或群聊之一');
      return this.listenerStatus;
    }
    if (!this.env.selfIdentity) {
      const self = await this.dwsClient.getSelfIdentity(resolvedDws, this.config.dwsProfile);
      if (self) {
        this.env = { ...this.env, selfIdentity: self };
      }
    }
    this.supervisor.start({
      dwsPath: resolvedDws,
      profile: this.config.dwsProfile,
      listenDirect: this.config.listenDirect,
      listenGroup: this.config.listenGroup
    });
    return this.listenerStatus;
  }

  async stopListeners(): Promise<ListenerRuntimeStatus> {
    await this.supervisor.stop();
    await this.store.saveDedupeKeys(this.debouncer.getDedupeKeys());
    return this.listenerStatus;
  }

  async toggleListeners(): Promise<ListenerRuntimeStatus> {
    if (this.listenerStatus.running) {
      return await this.stopListeners();
    }
    return await this.startListeners();
  }

  handleIncomingEvent(event: DingTalkImEvent, options?: { immediate?: boolean }): boolean {
    if (isSelfSentEvent(event, this.env.selfIdentity)) {
      void this.addDiagnostic(
        'info',
        'filter',
        `已忽略自己发出的消息 (${event.scope === 'direct' ? '单聊' : '群聊'}): ${truncateText(event.content, 50)}`
      );
      return false;
    }
    return this.debouncer.ingest(event, this.config, options);
  }

  async simulateToBot(input?: {
    scope?: ChatScope;
    senderName?: string;
    text?: string;
    imagePaths?: string[];
  }): Promise<DingTalkDeliveryRecord | null> {
    if (!this.config.targetBot) {
      throw new Error('请先在第 2 步选择一个 Orca Bot');
    }
    const now = Date.now();
    const scope: ChatScope = input?.scope === 'direct' ? 'direct' : 'group';
    const content = (input?.text || '这是一条来自 oneinone 的测试消息：请回复“已收到钉钉桥接测试”。').trim();
    const images = (input?.imagePaths ?? [])
      .filter(Boolean)
      .map(p => ({ localPath: p, messageId: `sim_msg_${now}`, source: 'direct' as const, fileName: basename(p) }));

    const ev: DingTalkImEvent = {
      eventId: `sim_${now}_${Math.random().toString(36).slice(2, 6)}`,
      scope,
      conversationId: scope === 'group' ? 'cid_sim_test' : 'dm_sim_test',
      senderName: input?.senderName || '测试同事',
      senderOpenDingtalkId: 'sim_user_001',
      messageId: `sim_msg_${now}`,
      content,
      timestamp: now,
      hasImage: images.length > 0
    };

    const batch: MessageBatch = {
      batchId: makeId('sim_batch'),
      scope,
      conversationId: ev.conversationId,
      senderName: ev.senderName,
      senderOpenDingtalkId: ev.senderOpenDingtalkId,
      anchorMessageId: ev.messageId,
      messages: [ev],
      combinedText: `[${ev.senderName}] ${ev.content}`,
      contextMessages: [],
      images,
      imageErrors: [],
      startedAt: now,
      flushedAt: now
    };

    return await this.handleBatch(batch, { simulated: true });
  }

  async handleBatch(
    batch: MessageBatch,
    options?: { simulated?: boolean }
  ): Promise<DingTalkDeliveryRecord | null> {
    if (!this.config.targetBot) {
      await this.addDiagnostic('warn', 'bridge', `收到钉钉消息但尚未绑定 Orca Bot，已跳过: ${truncateText(batch.combinedText, 60)}`);
      return null;
    }

    // Download attached screenshots when enabled (and not pre-populated by tests/simulation)
    if (
      this.config.enableScreenshotDownload &&
      batch.images.length === 0 &&
      batchHasImageSignals(batch)
    ) {
      const resolvedDws = resolveDwsBinary(this.config.dwsPath) || this.config.dwsPath || 'dws';
      const dl = await this.mediaDownloader.downloadBatchImages(batch, {
        dwsPath: resolvedDws,
        profile: this.config.dwsProfile,
        maxImages: this.config.maxImagesPerBatch
      });
      batch.images = dl.images;
      batch.imageErrors = dl.errors;
      void this.mediaDownloader.cleanupExpired();
      if (dl.images.length > 0) {
        await this.addDiagnostic('info', 'media', `已自动下载 ${dl.images.length} 张钉钉截图`);
      }
      if (dl.errors.length > 0) {
        await this.addDiagnostic('warn', 'media', `截图下载异常: ${dl.errors.join(' | ')}`);
      }
    }

    const requestId = makeId('dt');
    const targetId = extractTargetId(batch);
    const now = Date.now();
    const record: DingTalkDeliveryRecord = {
      id: requestId,
      batchId: batch.batchId,
      scope: batch.scope,
      conversationId: batch.conversationId,
      ...(batch.senderOpenDingtalkId ? { openDingTalkId: batch.senderOpenDingtalkId } : {}),
      ...(batch.senderUserId ? { senderUserId: batch.senderUserId } : {}),
      targetId,
      senderName: batch.senderName,
      content: truncateText(batch.combinedText, 500),
      imagePaths: batch.images.map(i => i.localPath),
      targetBot: this.config.targetBot,
      status: 'delivered',
      ...(options?.simulated ? { simulated: true } : {}),
      createdAt: now,
      updatedAt: now
    };

    const orcaCli = resolveOrcaBinary(this.config.orcaCliPath);
    const existingChatId = this.config.chatMode === 'per-chat' ? this.chatMap[batch.conversationId] : undefined;

    try {
      const res = await deliverBatchToBot({
        orcaCliPath: orcaCli,
        targetBot: this.config.targetBot,
        batch,
        requestId,
        replyMode: this.config.replyMode,
        chatMode: this.config.chatMode,
        existingChatId,
        execFileFn: this.execFileFn
      });
      if (this.config.chatMode === 'per-chat' && res.chatId) {
        this.chatMap[batch.conversationId] = res.chatId;
        record.botChatId = res.chatId;
        await this.store.saveChatMap(this.chatMap);
      }
      await this.addDiagnostic(
        'info',
        'bridge',
        `已转交 Bot「${this.config.targetBot}」: [${batch.senderName}] ${truncateText(batch.combinedText, 50)}${batch.images.length ? ` (截图 ${batch.images.length} 张)` : ''}`
      );
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      record.status = 'failed';
      record.error = msg;
      await this.addDiagnostic('error', 'bridge', `转交 Bot 失败: ${msg}`);
    }

    this.deliveries = [record, ...this.deliveries].slice(0, STORAGE_LIMITS.maxDeliveries);
    await this.store.saveDeliveries(this.deliveries);
    await this.store.saveDedupeKeys(this.debouncer.getDedupeKeys());
    await this.updateStatusBar();
    this.emitState();
    return record;
  }

  async handleMcpReply(input: {
    request_id?: string;
    scope?: ChatScope;
    target_id?: string;
    markdown: string;
  }): Promise<{ ok: boolean; status?: string; draft_id?: string; target_id?: string; error?: string }> {
    const markdown = String(input.markdown ?? '').trim();
    if (!markdown) {
      return { ok: false, error: 'markdown 不能为空' };
    }

    const matched = input.request_id
      ? this.deliveries.find(d => d.id === input.request_id)
      : undefined;

    const scope: ChatScope | undefined = input.scope ?? matched?.scope;
    const targetId = (input.target_id || matched?.targetId || '').trim();
    if (!scope || !targetId) {
      return { ok: false, error: '未找到有效的回复目标，请传入正确的 request_id 或 scope + target_id' };
    }

    const isSimulated = Boolean(matched?.simulated || isSimulatedTarget(targetId));

    if (this.config.replyMode === 'auto') {
      if (isSimulated) {
        if (matched) {
          matched.status = 'replied';
          matched.updatedAt = Date.now();
          await this.store.saveDeliveries(this.deliveries);
        }
        await this.addDiagnostic('info', 'reply', '测试消息模拟回发完成（未向真实钉钉发送）');
        this.emitState();
        return { ok: true, status: 'sent', target_id: targetId };
      }

      const dwsPath = resolveDwsBinary(this.config.dwsPath) || this.config.dwsPath || 'dws';
      const replyTarget = buildReplyTarget(scope, targetId, matched);
      let routeHint = `scope=${scope}`;
      try {
        routeHint = formatDwsReplyRoute(replyTarget, buildDwsReplyArgs(replyTarget, markdown, this.config.dwsProfile));
        await this.dwsClient.sendReply(dwsPath, this.config.dwsProfile, replyTarget, markdown);
        if (matched) {
          matched.status = 'replied';
          matched.updatedAt = Date.now();
          await this.store.saveDeliveries(this.deliveries);
        }
        await this.addDiagnostic('info', 'reply', `已自动回复钉钉 (${routeHint})`);
        this.emitState();
        return { ok: true, status: 'sent', target_id: targetId };
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        await this.addDiagnostic('error', 'reply', `自动回复钉钉失败 (${routeHint}): ${msg}`);
        return { ok: false, error: msg };
      }
    }

    // confirm mode -> create pending reply draft for user approval
    const now = Date.now();
    const draft: PendingReplyDraft = {
      id: makeId('draft'),
      ...(matched ? { requestId: matched.id, conversationId: matched.conversationId, senderName: matched.senderName } : {}),
      ...(matched?.openDingTalkId ? { openDingTalkId: matched.openDingTalkId } : {}),
      ...(matched?.senderUserId ? { senderUserId: matched.senderUserId } : {}),
      ...(isSimulated ? { simulated: true } : {}),
      scope,
      targetId,
      botName: this.config.targetBot || 'Orca Bot',
      markdown,
      status: 'pending',
      createdAt: now,
      updatedAt: now
    };
    this.drafts = [draft, ...this.drafts].slice(0, STORAGE_LIMITS.maxDrafts);
    if (matched) {
      matched.status = 'pending_reply';
      matched.updatedAt = now;
      await this.store.saveDeliveries(this.deliveries);
    }
    await this.store.saveDrafts(this.drafts);
    await this.notify('钉钉回复待确认', `${draft.senderName || targetId}: ${truncateText(markdown, 80)}`);
    await this.updateStatusBar();
    this.emitState();
    return { ok: true, status: 'pending_approval', draft_id: draft.id, target_id: targetId };
  }

  async approveReplyDraft(draftId: string, editedMarkdown?: string): Promise<PendingReplyDraft> {
    const draft = this.drafts.find(d => d.id === draftId);
    if (!draft) {
      throw new Error('未找到对应的回复草稿');
    }
    const text = (editedMarkdown !== undefined ? editedMarkdown : draft.markdown).trim();
    if (!text) {
      throw new Error('回复内容不能为空');
    }

    const isSimulated = Boolean(draft.simulated || isSimulatedTarget(draft.targetId));
    if (isSimulated) {
      draft.markdown = text;
      draft.status = 'sent';
      delete draft.error;
      draft.updatedAt = Date.now();
      if (draft.requestId) {
        const delivery = this.deliveries.find(d => d.id === draft.requestId);
        if (delivery) {
          delivery.status = 'replied';
          delivery.updatedAt = Date.now();
          await this.store.saveDeliveries(this.deliveries);
        }
      }
      await this.addDiagnostic('info', 'reply', '测试消息模拟回发完成（未向真实钉钉发送）');
      await this.store.saveDrafts(this.drafts);
      await this.updateStatusBar();
      this.emitState();
      return draft;
    }

    const dwsPath = resolveDwsBinary(this.config.dwsPath) || this.config.dwsPath || 'dws';
    const replyTarget = buildReplyTarget(draft.scope, draft.targetId, draft);
    let routeHint = `scope=${draft.scope}`;
    try {
      routeHint = formatDwsReplyRoute(replyTarget, buildDwsReplyArgs(replyTarget, text, this.config.dwsProfile));
      await this.dwsClient.sendReply(dwsPath, this.config.dwsProfile, replyTarget, text);
      draft.markdown = text;
      draft.status = 'sent';
      delete draft.error;
      draft.updatedAt = Date.now();
      if (draft.requestId) {
        const delivery = this.deliveries.find(d => d.id === draft.requestId);
        if (delivery) {
          delivery.status = 'replied';
          delivery.updatedAt = Date.now();
          await this.store.saveDeliveries(this.deliveries);
        }
      }
      await this.addDiagnostic('info', 'reply', `已确认并回复钉钉 (${routeHint})`);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      draft.status = 'failed';
      draft.error = msg;
      draft.updatedAt = Date.now();
      await this.addDiagnostic('error', 'reply', `回复钉钉失败 (${routeHint}): ${msg}`);
      await this.store.saveDrafts(this.drafts);
      await this.updateStatusBar();
      this.emitState();
      throw new Error(msg);
    }

    await this.store.saveDrafts(this.drafts);
    await this.updateStatusBar();
    this.emitState();
    return draft;
  }

  async rejectReplyDraft(draftId: string): Promise<void> {
    const draft = this.drafts.find(d => d.id === draftId);
    if (!draft) return;
    draft.status = 'rejected';
    draft.updatedAt = Date.now();
    await this.store.saveDrafts(this.drafts);
    await this.updateStatusBar();
    this.emitState();
  }

  async clearDeliveries(): Promise<void> {
    this.deliveries = [];
    this.drafts = this.drafts.filter(d => d.status === 'pending');
    await this.store.saveDeliveries(this.deliveries);
    await this.store.saveDrafts(this.drafts);
    this.emitState();
  }

  private async ensureMcpServer(): Promise<string> {
    if (this.injectedMcpServer) {
      this.mcpServer = this.injectedMcpServer;
      return this.mcpServer.isRunning() ? this.mcpServer.getUrl() : await this.mcpServer.start();
    }
    if (!this.mcpServer) {
      this.mcpServer = new DingTalkMcpServer({
        port: this.config.mcpPort,
        token: this.mcpToken,
        log: msg => this.orca.log(`[oneinone:mcp] ${msg}`),
        handlers: {
          onReply: input => this.handleMcpReply(input),
          onRecent: async ({ limit }) => {
            const n = limit ?? 10;
            return {
              ok: true,
              items: this.deliveries.slice(0, n).map(d => ({
                request_id: d.id,
                scope: d.scope,
                target_id: d.targetId,
                sender_name: d.senderName,
                content: d.content,
                status: d.status,
                image_count: d.imagePaths.length,
                created_at: new Date(d.createdAt).toISOString()
              }))
            };
          },
          onStatus: async () => ({
            ok: true,
            listener_running: this.listenerStatus.running,
            target_bot: this.config.targetBot,
            reply_mode: this.config.replyMode,
            pending_drafts: this.drafts.filter(d => d.status === 'pending').length,
            dws_found: this.env.dwsFound
          })
        }
      });
    }
    return await this.mcpServer.start();
  }

  private async safeListWorkspaces(): Promise<OrcaWorkspaceInfo[]> {
    if (this.disposed || !this.orca.host.has('workspace.list')) return [];
    try {
      const res = (await this.orca.host.call('workspace.list', {})) as { workspaces?: OrcaWorkspaceInfo[] };
      return Array.isArray(res?.workspaces) ? res.workspaces : [];
    } catch {
      return [];
    }
  }

  private async syncHostSetting(key: string, value: unknown): Promise<void> {
    if (this.disposed) return;
    try {
      if (this.orca.settings?.set) {
        await this.orca.settings.set(key, value);
      } else if (this.orca.host.has('settings.set')) {
        await this.orca.host.call('settings.set', { key, value });
      }
    } catch {
      // Never fail if settings sync is denied or consent revoked
    }
  }

  private async addDiagnostic(level: 'info' | 'warn' | 'error', stage: string, message: string): Promise<void> {
    if (this.disposed) return;
    const entry: DiagnosticEntry = {
      id: makeId('log'),
      timestamp: Date.now(),
      level,
      stage,
      message: truncateText(redactSecrets(message), 400)
    };
    this.diagnostics = [entry, ...this.diagnostics].slice(0, STORAGE_LIMITS.maxDiagnostics);
    try {
      this.orca.log(`[oneinone:${stage}] ${entry.message}`);
    } catch {
      // ignore
    }
    await this.store.saveDiagnostics(this.diagnostics).catch(() => undefined);
    this.emitState();
  }

  private async notify(title: string, body: string): Promise<void> {
    if (this.disposed || !this.orca.host.has('notifications.show')) return;
    try {
      await this.orca.host.call('notifications.show', {
        title,
        body: truncateText(body, 160)
      });
    } catch {
      // ignore
    }
  }

  private async updateStatusBar(): Promise<void> {
    if (this.disposed || !this.orca.host.has('statusBar.update')) return;
    const pending = this.drafts.filter(d => d.status === 'pending').length;
    let text = '钉钉Bot: 待配置';
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral';

    if (this.listenerStatus.direct.state === 'cooldown' || this.listenerStatus.group.state === 'cooldown') {
      text = '钉钉Bot: 冷却中';
      tone = 'danger';
    } else if (pending > 0) {
      text = `钉钉Bot: ${pending} 待确认`;
      tone = 'warning';
    } else if (this.listenerStatus.running) {
      text = `钉钉Bot: 监听中`;
      tone = 'success';
    } else if (this.config.targetBot) {
      text = `钉钉Bot: ${truncateText(this.config.targetBot, 10)}`;
      tone = 'neutral';
    }

    try {
      await this.orca.host.call('statusBar.update', {
        id: 'oneinone-status',
        text,
        icon: 'bot',
        tone,
        tooltip: this.config.targetBot
          ? `oneinone 已绑定 Bot「${this.config.targetBot}」，点击启停监听`
          : 'oneinone 钉钉 Bot 桥接（点击启停监听）'
      });
    } catch {
      // ignore consent/shutdown errors
    }
  }

  private emitState(): void {
    if (this.disposed) return;
    try {
      this.orca.panels.post('oneinone.state', toJsonSafe(this.getSnapshot()));
    } catch {
      // ignore when no panel is open or worker is stopping
    }
  }
}

export function isLocalFilePresent(path: string): boolean {
  return Boolean(path && existsSync(path));
}
