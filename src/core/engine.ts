import type {
  AgentStatusChangedEvent,
  AgentToolBeforeHookEvent,
  ChatScope,
  DiagnosticEntry,
  DigestItem,
  DingTalkImEvent,
  EngineStateSnapshot,
  HookResult,
  ListenerRuntimeStatus,
  MessageBatch,
  OrcaHostSnapshot,
  OrcaWorkerApi,
  PluginConfig,
  StorageBackend,
  TaskItem,
  TriageTaskSpec
} from '../types.ts';
import { createDefaultConfig, mergeConfig, PluginStore, redactSecrets, truncateText } from './store.ts';
import type { AutoReplyLedger } from './store.ts';
import { evaluateToolCallGuardrail } from './guardrails.ts';
import { DwsClient, DwsListenerSupervisor } from '../dws/client.ts';
import { DwsMediaDownloader } from '../dws/media.ts';
import { MessageDebouncer } from '../pipeline/debouncer.ts';
import { TriageEngine } from '../pipeline/triage.ts';
import { OrcaDispatcher } from '../orca/dispatcher.ts';

export interface EngineOptions {
  orca: OrcaWorkerApi;
  storage: StorageBackend;
  getTriageApiKey: () => Promise<string | null>;
  setTriageApiKey: (value: string | null) => Promise<void>;
  dwsClient?: DwsClient;
  mediaDownloader?: DwsMediaDownloader;
  supervisor?: DwsListenerSupervisor;
  triageEngine?: TriageEngine;
  dispatcher?: OrcaDispatcher;
}

export class OneInOneEngine {
  private readonly orca: OrcaWorkerApi;
  private readonly store: PluginStore;
  private readonly getTriageApiKey: () => Promise<string | null>;
  private readonly setTriageApiKey: (value: string | null) => Promise<void>;
  private readonly dwsClient: DwsClient;
  private readonly mediaDownloader: DwsMediaDownloader;
  private readonly supervisor: DwsListenerSupervisor;
  private readonly triageEngine: TriageEngine;
  private readonly dispatcher: OrcaDispatcher;
  private debouncer: MessageDebouncer;

  private config: PluginConfig = createDefaultConfig();
  private tasks: TaskItem[] = [];
  private digests: DigestItem[] = [];
  private diagnostics: DiagnosticEntry[] = [];
  private ledger: AutoReplyLedger = { date: '', count: 0, lastByConversation: {} };
  private hasTriageApiKey = false;
  private host: OrcaHostSnapshot = {
    projects: [],
    workspaces: [],
    installedAgents: [],
    bots: [],
    dwsProfiles: [],
    refreshedAt: 0
  };
  private listenerStatus: ListenerRuntimeStatus = {
    running: false,
    direct: { state: 'stopped', retriesUsed: 0 },
    group: { state: 'stopped', retriesUsed: 0 }
  };

  // Synchronous lookup maps for <1ms agent.tool.before hooks
  private readonly terminalTaskMap = new Map<string, string>();
  private readonly taskBatchMap = new Map<string, MessageBatch>();
  private initialized = false;

  constructor(options: EngineOptions) {
    this.orca = options.orca;
    this.store = new PluginStore(options.storage);
    this.getTriageApiKey = options.getTriageApiKey;
    this.setTriageApiKey = options.setTriageApiKey;
    this.dwsClient = options.dwsClient ?? new DwsClient();
    this.mediaDownloader = options.mediaDownloader ?? new DwsMediaDownloader();
    this.triageEngine = options.triageEngine ?? new TriageEngine();
    this.dispatcher = options.dispatcher ?? new OrcaDispatcher(options.orca, this.dwsClient);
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
        void this.addDiagnostic('info', 'debounce', `${reason}: [${ev.senderName}] ${truncateText(ev.content, 60)}`);
      }
    });
  }

  async init(settingsOverrides?: Partial<PluginConfig>): Promise<void> {
    if (this.initialized) return;
    this.config = await this.store.loadConfig();
    if (settingsOverrides) {
      this.config = mergeConfig(this.config, settingsOverrides);
    }
    this.tasks = await this.store.loadTasks();
    this.digests = await this.store.loadDigests();
    this.diagnostics = await this.store.loadDiagnostics();
    this.ledger = await this.store.loadAutoReplyLedger();
    const dedupeKeys = await this.store.loadDedupeKeys();

    this.debouncer = new MessageDebouncer(
      {
        onBatch: batch => {
          void this.handleBatch(batch);
        },
        onFiltered: (ev, reason) => {
          void this.addDiagnostic('info', 'debounce', `${reason}: [${ev.senderName}] ${truncateText(ev.content, 60)}`);
        }
      },
      dedupeKeys
    );

    // Rebuild terminal -> task map for active tasks
    for (const t of this.tasks) {
      if (t.orcaTerminalId && (t.status === 'dispatched' || t.status === 'blocked')) {
        this.terminalTaskMap.set(t.orcaTerminalId, t.id);
      }
    }

    const key = await this.getTriageApiKey();
    this.hasTriageApiKey = Boolean(key && key.trim());

    this.initialized = true;
    void this.mediaDownloader.cleanupExpired();
    await this.refreshHostDiscovery();
    await this.updateStatusBar();

    if (this.config.autoStartListener) {
      this.startListeners();
    }
  }

  async shutdown(): Promise<void> {
    this.debouncer.dispose();
    await this.supervisor.stop();
    await this.store.saveDedupeKeys(this.debouncer.getDedupeKeys());
    await this.store.saveTasks(this.tasks);
    await this.store.saveDigests(this.digests);
    await this.store.saveDiagnostics(this.diagnostics);
  }

  getSnapshot(): EngineStateSnapshot {
    const pendingApproval = this.tasks.filter(
      t => t.status === 'awaiting_exec_approval' || t.status === 'awaiting_reply_approval'
    ).length;
    const active = this.tasks.filter(t => t.status === 'dispatched' || t.status === 'blocked').length;
    const finished = this.tasks.filter(
      t => t.status === 'completed' || t.status === 'rejected' || t.status === 'failed'
    ).length;
    const guardrailBlocks = this.tasks.reduce((sum, t) => sum + t.guardrailDenials.length, 0);

    return {
      config: this.config,
      hasTriageApiKey: this.hasTriageApiKey,
      listener: this.listenerStatus,
      tasks: this.tasks,
      digests: this.digests,
      diagnostics: this.diagnostics,
      host: this.host,
      dailyAutoReplyCount: this.ledger.count,
      counts: {
        total: this.tasks.length,
        pendingApproval,
        active,
        finished,
        guardrailBlocks
      }
    };
  }

  async refreshHostDiscovery(): Promise<OrcaHostSnapshot> {
    this.host = await this.dispatcher.discoverHostState(this.config);
    this.emitState();
    return this.host;
  }

  async updateConfig(patch: Partial<PluginConfig>, apiKeyPatch?: string | null): Promise<EngineStateSnapshot> {
    const prev = this.config;
    this.config = mergeConfig(this.config, patch);
    await this.store.saveConfig(this.config);

    if (apiKeyPatch !== undefined) {
      await this.setTriageApiKey(apiKeyPatch && apiKeyPatch.trim() ? apiKeyPatch.trim() : null);
      this.hasTriageApiKey = Boolean(apiKeyPatch && apiKeyPatch.trim());
    }

    if (
      prev.triageOrcaAgent !== this.config.triageOrcaAgent ||
      prev.triageOrcaModel !== this.config.triageOrcaModel ||
      prev.triageWorkspaceId !== this.config.triageWorkspaceId
    ) {
      this.triageEngine.resetOrcaSession();
    }

    const listenerChanged =
      prev.dwsPath !== this.config.dwsPath ||
      prev.dwsProfile !== this.config.dwsProfile ||
      prev.listenDirect !== this.config.listenDirect ||
      prev.listenGroup !== this.config.listenGroup;

    if (this.listenerStatus.running && listenerChanged) {
      await this.supervisor.stop();
      this.startListeners();
    }

    await this.addDiagnostic('info', 'system', '配置已保存');
    this.emitState();
    return this.getSnapshot();
  }

  startListeners(): ListenerRuntimeStatus {
    this.supervisor.start({
      dwsPath: this.config.dwsPath,
      profile: this.config.dwsProfile,
      listenDirect: this.config.listenDirect,
      listenGroup: this.config.listenGroup
    });
    this.listenerStatus = this.supervisor.getStatus();
    void this.updateStatusBar();
    this.emitState();
    return this.listenerStatus;
  }

  async stopListeners(): Promise<ListenerRuntimeStatus> {
    await this.supervisor.stop();
    this.listenerStatus = this.supervisor.getStatus();
    await this.updateStatusBar();
    this.emitState();
    return this.listenerStatus;
  }

  async toggleListeners(): Promise<ListenerRuntimeStatus> {
    if (this.listenerStatus.running) {
      return await this.stopListeners();
    }
    return this.startListeners();
  }

  handleIncomingEvent(event: DingTalkImEvent, options?: { immediate?: boolean }): boolean {
    const accepted = this.debouncer.ingest(event, this.config, options);
    void this.store.saveDedupeKeys(this.debouncer.getDedupeKeys());
    return accepted;
  }

  async simulateIncomingMessage(input: {
    scope: ChatScope;
    conversationId?: string;
    senderName?: string;
    senderOpenDingtalkId?: string;
    text: string;
    imagePaths?: string[];
  }): Promise<TaskItem[]> {
    const text = input.text.trim();
    if (!text) return [];
    const now = Date.now();
    const convId = input.conversationId?.trim() || (input.scope === 'group' ? 'sim_group_ops' : 'sim_dm_owner');
    const event: DingTalkImEvent = {
      eventId: `sim_${now}_${Math.random().toString(36).slice(2, 7)}`,
      scope: input.scope,
      conversationId: convId,
      senderName: input.senderName?.trim() || '模拟同事',
      senderOpenDingtalkId: input.senderOpenDingtalkId?.trim() || 'sim_open_user_01',
      messageId: `sim_msg_${now}`,
      content: text,
      timestamp: now
    };
    const images = (input.imagePaths ?? []).map(p => ({
      localPath: p,
      messageId: event.messageId,
      source: 'direct' as const
    }));
    const batch: MessageBatch = {
      batchId: `sim_batch_${now}`,
      scope: event.scope,
      conversationId: event.conversationId,
      senderName: event.senderName,
      senderOpenDingtalkId: event.senderOpenDingtalkId,
      anchorMessageId: event.messageId,
      messages: [event],
      combinedText: `[${event.senderName}] ${event.content}`,
      contextMessages: [],
      images,
      imageErrors: [],
      startedAt: now,
      flushedAt: now
    };
    return await this.processBatch(batch, true);
  }

  private async handleBatch(batch: MessageBatch): Promise<void> {
    if (batch.scope === 'group') {
      batch.contextMessages = await this.dwsClient.fetchRecentMessages(
        this.config.dwsPath,
        this.config.dwsProfile,
        batch.conversationId,
        6
      );
    }

    const hasMedia = batch.messages.some(m => m.hasImage || (m.imageRefs && m.imageRefs.length > 0));
    if (this.config.enableScreenshotDownload && hasMedia) {
      const result = await this.mediaDownloader.downloadBatchImages(batch, {
        dwsPath: this.config.dwsPath,
        profile: this.config.dwsProfile,
        maxImages: this.config.maxImagesPerBatch
      });
      batch.images = result.images;
      batch.imageErrors = result.errors;
      if (result.images.length > 0) {
        await this.addDiagnostic('info', 'dws', `已自动下载 ${result.images.length} 张钉钉截图供 Agent 查看`);
      }
      if (result.errors.length > 0) {
        await this.addDiagnostic('warn', 'dws', `部分截图下载失败: ${result.errors.join('；')}`);
      }
      void this.mediaDownloader.cleanupExpired();
    }

    await this.processBatch(batch, false);
  }

  private resolveTriageWorkspacePath(): string | undefined {
    if (this.config.triageWorkspaceId) {
      const hit = this.host.workspaces.find(w => w.id === this.config.triageWorkspaceId);
      if (hit?.path) return hit.path;
    }
    const localWs = this.host.workspaces.find(w => !w.hostId || w.hostId === 'local');
    return localWs?.path || undefined;
  }

  private async processBatch(batch: MessageBatch, simulated: boolean): Promise<TaskItem[]> {
    const apiKey = simulated ? null : await this.getTriageApiKey();
    const defaultAgent = this.host.installedAgents.find(a => a.isDefault)?.id || 'claude';
    const decision = await this.triageEngine.triage(
      batch,
      this.config,
      apiKey,
      this.host.projects,
      {
        triageWorkspacePath: this.resolveTriageWorkspacePath(),
        defaultAgent,
        forceHeuristic: simulated,
        onWarn: warnMsg => void this.addDiagnostic('warn', 'triage', warnMsg)
      }
    );

    if (decision.action === 'ignore') {
      await this.addDiagnostic('info', 'triage', `已忽略: ${decision.reason} (${truncateText(batch.combinedText, 60)})`);
      return [];
    }

    if (decision.action === 'digest') {
      const item: DigestItem = {
        id: `dig_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        scope: batch.scope,
        conversationId: batch.conversationId,
        senderName: batch.senderName,
        note: decision.digestNote || decision.reason,
        sourceText: truncateText(batch.combinedText, 400),
        timestamp: Date.now()
      };
      this.digests.unshift(item);
      this.digests = this.digests.slice(0, 100);
      await this.store.saveDigests(this.digests);
      await this.addDiagnostic('info', 'triage', `已记入摘要: ${truncateText(item.note, 60)}`);
      this.emitState();
      return [];
    }

    const created: TaskItem[] = [];
    for (const spec of decision.tasks) {
      const task = await this.createAndMaybeDispatch(spec, batch, decision.engine, simulated);
      if (task) created.push(task);
    }
    await this.persistAndEmit();
    return created;
  }

  private async createAndMaybeDispatch(
    spec: TriageTaskSpec,
    batch: MessageBatch,
    triageEngine: 'orca-agent' | 'llm' | 'heuristic',
    simulated: boolean
  ): Promise<TaskItem | null> {
    const route = this.config.routes[spec.kind];
    if (route && !route.enabled) {
      await this.addDiagnostic('info', 'dispatch', `路由 ${spec.kind} 已关闭，跳过任务「${spec.title}」`);
      return null;
    }

    const now = Date.now();
    const task: TaskItem = {
      id: `task_${now}_${Math.random().toString(36).slice(2, 6)}`,
      batchId: batch.batchId,
      scope: batch.scope,
      conversationId: batch.conversationId,
      senderName: batch.senderName,
      senderOpenDingtalkId: batch.senderOpenDingtalkId,
      anchorMessageId: batch.anchorMessageId,
      sourceText: batch.combinedText,
      kind: spec.kind,
      title: spec.title,
      summary: spec.summary,
      projectHint: spec.projectHint,
      riskLevel: spec.riskLevel,
      status: spec.riskLevel === 'L3_CONFIRM_EXEC' ? 'awaiting_exec_approval' : 'dispatched',
      execApproved: spec.riskLevel !== 'L3_CONFIRM_EXEC',
      ...(spec.executionPlan ? { executionPlan: spec.executionPlan } : {}),
      imagePaths: (batch.images ?? []).map(i => i.localPath),
      guardrailDenials: [],
      triageEngine,
      simulated,
      createdAt: now,
      updatedAt: now
    };

    this.tasks.unshift(task);
    this.taskBatchMap.set(task.id, batch);

    if (task.status === 'awaiting_exec_approval') {
      await this.addDiagnostic('warn', 'dispatch', `高危操作挂起待审批 (L3): ${task.title}`);
      await this.notify(`oneinone 待批准执行`, `[${task.kind}] ${task.title}`);
      return task;
    }

    await this.executeDispatch(task, batch);
    return task;
  }

  private async executeDispatch(task: TaskItem, batch: MessageBatch | null): Promise<void> {
    try {
      const dispatched = await this.dispatcher.dispatchTask(task, batch, this.config, this.host);
      task.orcaProjectId = dispatched.orcaProjectId;
      task.orcaWorkspaceId = dispatched.orcaWorkspaceId;
      task.orcaTerminalId = dispatched.orcaTerminalId;
      task.orcaAgent = dispatched.orcaAgent;
      task.status = 'dispatched';
      task.updatedAt = Date.now();
      if (task.orcaTerminalId) {
        this.terminalTaskMap.set(task.orcaTerminalId, task.id);
      }

      if (task.simulated && dispatched.simulatedReply) {
        task.outputSummary = dispatched.simulatedOutput;
        task.replyDraft = dispatched.simulatedReply;
        await this.finishTaskOutput(task);
      } else {
        await this.addDiagnostic('info', 'dispatch', `已派发给 Orca (${dispatched.orcaAgent}): ${task.title}`);
      }
    } catch (err) {
      task.status = 'failed';
      task.error = redactSecrets(err instanceof Error ? err.message : String(err));
      task.updatedAt = Date.now();
      await this.addDiagnostic('error', 'dispatch', `派发失败「${task.title}」: ${task.error}`);
    }
  }

  // Synchronous fail-fast hook for Orca's agent.tool.before (NO await before returning deny!)
  handleToolBeforeHook(event: AgentToolBeforeHookEvent): HookResult | undefined {
    const termId = event.terminalId;
    if (!termId) return undefined;
    const taskId = this.terminalTaskMap.get(termId);
    if (!taskId) return undefined;
    const task = this.tasks.find(t => t.id === taskId);
    if (!task) return undefined;

    const check = evaluateToolCallGuardrail(
      {
        taskKind: task.kind,
        riskLevel: task.riskLevel,
        execApproved: task.execApproved,
        enableReadOnlyGuardrail: this.config.enableReadOnlyGuardrail
      },
      event.tool,
      event.input
    );

    if (!check.allow) {
      const reason = check.reason || 'oneinone 安全护栏拦截了该工具调用';
      task.guardrailDenials.push(`${event.tool}: ${reason}`);
      task.updatedAt = Date.now();
      void this.addDiagnostic('warn', 'guardrail', `已拦截 [${task.kind}] ${task.title} -> ${event.tool}`);
      void this.persistAndEmit();
      return { deny: reason };
    }

    return undefined;
  }

  async handleAgentStatusChanged(event: AgentStatusChangedEvent): Promise<void> {
    if (!event.terminalId) return;
    const taskId = this.terminalTaskMap.get(event.terminalId);
    if (!taskId) return;
    const task = this.tasks.find(t => t.id === taskId);
    if (!task) return;
    if (task.status === 'completed' || task.status === 'rejected' || task.status === 'failed') return;

    if (event.state === 'blocked' || event.state === 'waiting') {
      task.status = 'blocked';
      task.updatedAt = Date.now();
      await this.notify('oneinone Agent 需要你处理', `${task.title} 当前处于等待确认状态`);
      await this.persistAndEmit();
      return;
    }

    if (event.state === 'done') {
      const lines = await this.dispatcher.readTerminalOutput(event.terminalId);
      const { outputSummary, replyDraft } = this.dispatcher.extractReplyDraft(lines, task);
      task.outputSummary = outputSummary;
      task.replyDraft = replyDraft;
      this.terminalTaskMap.delete(event.terminalId);
      await this.finishTaskOutput(task);
      await this.persistAndEmit();
    }
  }

  private async finishTaskOutput(task: TaskItem): Promise<void> {
    task.updatedAt = Date.now();
    // Simulated tasks always stay in review so no real DingTalk message is sent
    if (task.simulated) {
      task.status = 'awaiting_reply_approval';
      await this.addDiagnostic('info', 'reply', `模拟任务完成，等待审核草稿: ${task.title}`);
      return;
    }

    if (task.riskLevel === 'L1_AUTO') {
      const now = Date.now();
      this.ledger = await this.store.loadAutoReplyLedger(now);
      const lastSent = this.ledger.lastByConversation[task.conversationId] ?? 0;
      const inCooldown = this.config.replyCooldownSec > 0 && now - lastSent < this.config.replyCooldownSec * 1000;
      const overDailyCap = this.ledger.count >= this.config.dailyAutoReplyLimit;

      if (inCooldown || overDailyCap) {
        task.status = 'awaiting_reply_approval';
        await this.addDiagnostic(
          'warn',
          'reply',
          `自动回复触发${inCooldown ? '会话冷却' : '每日上限'}，已转为待人工确认: ${task.title}`
        );
        await this.notify('oneinone 待确认回复', task.title);
        return;
      }

      try {
        await this.deliverReplyToDingTalk(task, task.replyDraft || `已完成「${task.title}」`);
        this.ledger.count += 1;
        this.ledger.lastByConversation[task.conversationId] = now;
        await this.store.saveAutoReplyLedger(this.ledger);
      } catch (err) {
        task.status = 'awaiting_reply_approval';
        task.error = redactSecrets(err instanceof Error ? err.message : String(err));
        await this.addDiagnostic('error', 'reply', `自动回发失败，已转为待人工确认: ${task.error}`);
      }
      return;
    }

    task.status = 'awaiting_reply_approval';
    await this.notify('oneinone 待审核回复', `[${task.kind}] ${task.title}`);
  }

  private async deliverReplyToDingTalk(task: TaskItem, content: string): Promise<void> {
    if (task.simulated) {
      task.replyDraft = content;
      task.replySentAt = Date.now();
      task.replyTargetSummary = `[模拟回发] ${task.scope === 'group' ? task.conversationId : task.senderOpenDingtalkId}`;
      task.status = 'completed';
      task.updatedAt = Date.now();
      await this.addDiagnostic('info', 'reply', `模拟已发送回复: ${task.title}`);
      return;
    }

    await this.dwsClient.sendReply(
      this.config.dwsPath,
      this.config.dwsProfile,
      {
        scope: task.scope,
        conversationId: task.conversationId,
        senderOpenDingtalkId: task.senderOpenDingtalkId,
        replyToMessageId: task.anchorMessageId
      },
      content,
      false
    );
    task.replyDraft = content;
    task.replySentAt = Date.now();
    task.replyTargetSummary = task.scope === 'group' ? `群聊 ${task.conversationId}` : `单聊 ${task.senderOpenDingtalkId}`;
    task.status = 'completed';
    task.updatedAt = Date.now();
    await this.addDiagnostic('info', 'reply', `已通过 dws 发回钉钉: ${task.title}`);
  }

  async approveExecution(taskId: string): Promise<TaskItem | null> {
    const task = this.tasks.find(t => t.id === taskId);
    if (!task || task.status !== 'awaiting_exec_approval') return null;
    task.execApproved = true;
    task.updatedAt = Date.now();
    const batch = this.taskBatchMap.get(task.id) ?? null;
    await this.executeDispatch(task, batch);
    await this.persistAndEmit();
    return task;
  }

  async approveReply(taskId: string, editedReply?: string): Promise<TaskItem | null> {
    const task = this.tasks.find(t => t.id === taskId);
    if (!task || task.status !== 'awaiting_reply_approval') return null;
    const text = (editedReply ?? task.replyDraft ?? '').trim();
    if (!text) {
      throw new Error('回复内容不能为空');
    }
    try {
      await this.deliverReplyToDingTalk(task, text);
    } catch (err) {
      task.error = redactSecrets(err instanceof Error ? err.message : String(err));
      task.updatedAt = Date.now();
      await this.addDiagnostic('error', 'reply', `发送钉钉回复失败: ${task.error}`);
      await this.persistAndEmit();
      throw err;
    }
    await this.persistAndEmit();
    return task;
  }

  async rejectTask(taskId: string, reason?: string): Promise<TaskItem | null> {
    const task = this.tasks.find(t => t.id === taskId);
    if (!task) return null;
    if (task.orcaTerminalId) {
      this.terminalTaskMap.delete(task.orcaTerminalId);
    }
    task.status = 'rejected';
    task.error = reason ? truncateText(reason, 200) : undefined;
    task.updatedAt = Date.now();
    await this.addDiagnostic('info', 'system', `已忽略/拒绝任务: ${task.title}`);
    await this.persistAndEmit();
    return task;
  }

  async openTaskWorkspace(taskId: string): Promise<boolean> {
    const task = this.tasks.find(t => t.id === taskId);
    if (!task || task.simulated) return false;
    if (task.orcaTerminalId && this.orca.host.has('terminal.focus')) {
      try {
        await this.orca.host.call('terminal.focus', { terminalId: task.orcaTerminalId });
        return true;
      } catch {
        // fallback to workspace.open
      }
    }
    if (task.orcaWorkspaceId && this.orca.host.has('workspace.open')) {
      try {
        await this.orca.host.call('workspace.open', { workspaceId: task.orcaWorkspaceId });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async clearFinishedTasks(): Promise<number> {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter(
      t => t.status !== 'completed' && t.status !== 'rejected' && t.status !== 'failed'
    );
    const removed = before - this.tasks.length;
    await this.persistAndEmit();
    return removed;
  }

  private async addDiagnostic(
    level: 'info' | 'warn' | 'error',
    stage: DiagnosticEntry['stage'],
    message: string
  ): Promise<void> {
    const entry: DiagnosticEntry = {
      id: `diag_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      level,
      stage,
      message: redactSecrets(message),
      timestamp: Date.now()
    };
    this.diagnostics.unshift(entry);
    this.diagnostics = this.diagnostics.slice(0, 50);
    await this.store.saveDiagnostics(this.diagnostics);
    this.orca.log(`[oneinone:${stage}] ${entry.message}`);
  }

  private async notify(title: string, body: string): Promise<void> {
    if (!this.orca.host.has('notifications.show')) return;
    try {
      await this.orca.host.call('notifications.show', { title, body: truncateText(body, 160) });
    } catch {
      // non-fatal
    }
  }

  private async updateStatusBar(): Promise<void> {
    if (!this.orca.host.has('statusBar.update')) return;
    const snap = this.getSnapshot();
    const pending = snap.counts.pendingApproval;
    const readyCount =
      (snap.listener.direct.state === 'ready' ? 1 : 0) +
      (snap.listener.group.state === 'ready' ? 1 : 0);
    const hasErr =
      snap.listener.direct.state === 'error' ||
      snap.listener.direct.state === 'cooldown' ||
      snap.listener.group.state === 'error' ||
      snap.listener.group.state === 'cooldown';

    let text = 'oneinone: 已停止';
    let tone: 'neutral' | 'success' | 'warning' | 'danger' = 'neutral';

    if (hasErr) {
      text = `oneinone: 监听异常${pending > 0 ? ` · ${pending} 待审` : ''}`;
      tone = 'danger';
    } else if (snap.listener.running) {
      text = `oneinone: 监听中(${readyCount})${pending > 0 ? ` · ${pending} 待审` : ''}`;
      tone = pending > 0 ? 'warning' : 'success';
    } else if (pending > 0) {
      text = `oneinone: ${pending} 待审批`;
      tone = 'warning';
    }

    try {
      await this.orca.host.call('statusBar.update', {
        id: 'oneinone-status',
        text,
        tone,
        tooltip: `单聊: ${snap.listener.direct.state} | 群聊: ${snap.listener.group.state} | 待审批: ${pending}`
      });
    } catch {
      // non-fatal
    }
  }

  private async persistAndEmit(): Promise<void> {
    await this.store.saveTasks(this.tasks);
    await this.updateStatusBar();
    this.emitState();
  }

  private emitState(): void {
    try {
      this.orca.panels.post('oneinone.state', this.getSnapshot());
    } catch {
      // ignore if no panel open
    }
  }
}
