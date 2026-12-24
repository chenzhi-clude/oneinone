export type TaskKind = 'data-check' | 'ops-action' | 'dev-feature' | 'bug-fix';

export type RiskLevel = 'L1_AUTO' | 'L2_CONFIRM_REPLY' | 'L3_CONFIRM_EXEC';

export type TaskStatus =
  | 'awaiting_exec_approval'
  | 'dispatched'
  | 'blocked'
  | 'awaiting_reply_approval'
  | 'completed'
  | 'rejected'
  | 'failed';

export type ChatScope = 'direct' | 'group';

export type StreamState = 'stopped' | 'starting' | 'ready' | 'reconnecting' | 'error' | 'cooldown';

export type TriageMode = 'orca-agent' | 'openai-api' | 'heuristic';

export interface ImageRef {
  resourceType: 'mediaId' | 'fileId' | 'unknown';
  resourceId?: string;
  messageId: string;
  conversationId: string;
  source: 'direct' | 'quoted' | 'forwarded';
  fileName?: string;
  mimeType?: string;
  downloadArgs?: string[];
}

export interface DownloadedImage {
  localPath: string;
  messageId: string;
  source: 'direct' | 'quoted' | 'forwarded';
  fileName?: string;
}

export interface QuotedMessage {
  messageId: string;
  conversationId: string;
  senderName: string;
  senderOpenDingtalkId: string;
  content: string;
  timestamp: number;
  imageRefs?: ImageRef[];
  hasImage?: boolean;
}

export interface DingTalkImEvent {
  eventId: string;
  scope: ChatScope;
  conversationId: string;
  senderName: string;
  senderOpenDingtalkId: string;
  messageId: string;
  content: string;
  timestamp: number;
  imageRefs?: ImageRef[];
  hasImage?: boolean;
  quotedMessage?: QuotedMessage;
  forwardMessages?: QuotedMessage[];
  raw?: unknown;
}

export interface ContextMessage {
  senderName: string;
  content: string;
  timestamp: number;
}

export interface MessageBatch {
  batchId: string;
  scope: ChatScope;
  conversationId: string;
  senderName: string;
  senderOpenDingtalkId: string;
  anchorMessageId: string;
  messages: DingTalkImEvent[];
  combinedText: string;
  contextMessages: ContextMessage[];
  images: DownloadedImage[];
  imageErrors: string[];
  startedAt: number;
  flushedAt: number;
}

export interface TriageTaskSpec {
  kind: TaskKind;
  title: string;
  summary: string;
  projectHint: string;
  riskLevel: RiskLevel;
  suggestedReply?: string;
  executionPlan?: string;
}

export interface TriageDecision {
  action: 'ignore' | 'digest' | 'dispatch';
  reason: string;
  digestNote?: string;
  tasks: TriageTaskSpec[];
  engine: 'orca-agent' | 'llm' | 'heuristic';
}

export interface RouteRule {
  kind: TaskKind;
  enabled: boolean;
  agent: string;
  workspaceId: string;
  defaultProjectId: string;
  defaultRisk: RiskLevel;
  extraPrompt: string;
}

export interface ProjectAlias {
  keyword: string;
  projectId: string;
  projectName: string;
}

export interface PluginConfig {
  dwsPath: string;
  dwsProfile: string;
  orcaCliPath: string;
  listenDirect: boolean;
  listenGroup: boolean;
  debounceSec: number;
  maxWaitSec: number;
  autoStartListener: boolean;
  enableReadOnlyGuardrail: boolean;
  triageMode: TriageMode;
  triageOrcaAgent: string;
  triageOrcaModel: string;
  triageWorkspaceId: string;
  enableScreenshotDownload: boolean;
  maxImagesPerBatch: number;
  triageBaseUrl: string;
  triageModel: string;
  meContext: string;
  ignoreConversations: string[];
  ignoreSenders: string[];
  replyCooldownSec: number;
  dailyAutoReplyLimit: number;
  routes: Record<TaskKind, RouteRule>;
  projectAliases: ProjectAlias[];
}

export interface TaskItem {
  id: string;
  batchId: string;
  scope: ChatScope;
  conversationId: string;
  senderName: string;
  senderOpenDingtalkId: string;
  anchorMessageId: string;
  sourceText: string;
  kind: TaskKind;
  title: string;
  summary: string;
  projectHint: string;
  riskLevel: RiskLevel;
  status: TaskStatus;
  execApproved: boolean;
  executionPlan?: string;
  orcaProjectId?: string;
  orcaWorkspaceId?: string;
  orcaTerminalId?: string;
  orcaAgent?: string;
  outputSummary?: string;
  replyDraft?: string;
  replySentAt?: number;
  replyTargetSummary?: string;
  imagePaths: string[];
  guardrailDenials: string[];
  triageEngine: 'orca-agent' | 'llm' | 'heuristic';
  error?: string;
  simulated: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DigestItem {
  id: string;
  scope: ChatScope;
  conversationId: string;
  senderName: string;
  note: string;
  sourceText: string;
  timestamp: number;
}

export interface DiagnosticEntry {
  id: string;
  level: 'info' | 'warn' | 'error';
  stage: 'dws' | 'debounce' | 'triage' | 'dispatch' | 'guardrail' | 'reply' | 'storage' | 'system';
  message: string;
  timestamp: number;
}

export interface StreamRuntimeStatus {
  state: StreamState;
  subscribeId?: string;
  lastReadyAt?: number;
  lastEventAt?: number;
  lastError?: string;
  retriesUsed: number;
  nextRetryAt?: number;
}

export interface ListenerRuntimeStatus {
  running: boolean;
  direct: StreamRuntimeStatus;
  group: StreamRuntimeStatus;
}

export interface OrcaProjectInfo {
  id: string;
  name: string;
  kind: 'git' | 'folder';
  hostId: string | null;
  path: string;
  hidden?: boolean;
}

export interface OrcaWorkspaceInfo {
  id: string;
  kind: 'worktree' | 'folder';
  name: string;
  project?: string | null;
  projectId?: string | null;
  path: string;
  branch: string | null;
  hostId: string | null;
}

export interface OrcaAgentInfo {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface OrcaBotInfo {
  name: string;
  model?: string;
}

export interface DwsProfileInfo {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface OrcaHostSnapshot {
  projects: OrcaProjectInfo[];
  workspaces: OrcaWorkspaceInfo[];
  installedAgents: OrcaAgentInfo[];
  bots: OrcaBotInfo[];
  dwsProfiles: DwsProfileInfo[];
  refreshedAt: number;
}

export interface EngineStateSnapshot {
  config: PluginConfig;
  hasTriageApiKey: boolean;
  listener: ListenerRuntimeStatus;
  tasks: TaskItem[];
  digests: DigestItem[];
  diagnostics: DiagnosticEntry[];
  host: OrcaHostSnapshot;
  dailyAutoReplyCount: number;
  counts: {
    total: number;
    pendingApproval: number;
    active: number;
    finished: number;
    guardrailBlocks: number;
  };
}

export interface GuardrailCheckResult {
  allow: boolean;
  reason?: string;
}

export interface StorageBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface AgentStatusChangedEvent {
  workspaceId: string | null;
  workspaceListId?: string;
  paneKey: string;
  terminalId?: string;
  title?: string;
  state: 'working' | 'blocked' | 'waiting' | 'done';
  receivedAt: number;
  mainAgent?: {
    state: 'working' | 'blocked' | 'waiting' | 'done';
    outcome?: 'success' | 'failure' | 'cancellation' | 'superseded' | 'interruption' | 'unconfirmed';
    stateStartedAt: number;
  };
  sessionId?: string;
}

export interface AgentToolBeforeHookEvent {
  agent: string;
  workspaceId: string | null;
  terminalId?: string;
  tool: string;
  input: unknown;
  callId?: string;
}

export interface HookResult {
  deny?: string;
}

export interface OrcaWorkerApi {
  readonly api?: { major: number; minor: number };
  readonly grantedCapabilities?: readonly string[];
  host: {
    has(method: string): boolean;
    call(method: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
  };
  commands: {
    register(
      id: string,
      handler: (args: unknown, ctx: { signal: AbortSignal }) => unknown
    ): { dispose(): void };
  };
  events: {
    on(
      event: string,
      handler: (payload: unknown) => void | Promise<void>
    ): { dispose(): void };
  };
  hooks: {
    on(
      hook: string,
      handler: (
        event: unknown,
        next: (updated: unknown) => HookResult | void | Promise<HookResult | void>
      ) => HookResult | void | Promise<HookResult | void>
    ): { dispose(): void };
  };
  panels: {
    handle(
      name: string,
      handler: (input: unknown, ctx: { panel?: string; signal: AbortSignal }) => unknown
    ): { dispose(): void };
    post(name: string, payload: unknown, options?: { panel?: string }): void;
  };
  log(message: string): void;
}
