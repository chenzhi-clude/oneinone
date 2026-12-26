export type ChatScope = 'direct' | 'group';

export type StreamState = 'stopped' | 'starting' | 'ready' | 'reconnecting' | 'error' | 'cooldown';

export type ReplyMode = 'confirm' | 'auto';

export type BotChatMode = 'home' | 'per-chat';

export type BotToolAttachState = 'unknown' | 'attached' | 'not_attached' | 'stale_url' | 'error';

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
  senderUserId?: string;
  senderUnionId?: string;
  isSelf?: boolean;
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
  senderUserId?: string;
  anchorMessageId: string;
  messages: DingTalkImEvent[];
  combinedText: string;
  contextMessages: ContextMessage[];
  images: DownloadedImage[];
  imageErrors: string[];
  startedAt: number;
  flushedAt: number;
}

export interface DwsSelfIdentity {
  userId?: string;
  openDingTalkId?: string;
  unionId?: string;
  name?: string;
}

export interface DwsProfileInfo {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface StreamRuntimeStatus {
  state: StreamState;
  retriesUsed: number;
  subscribeId?: string;
  lastError?: string;
  lastReadyAt?: number;
  lastEventAt?: number;
  nextRetryAt?: number;
}

export interface ListenerRuntimeStatus {
  running: boolean;
  direct: StreamRuntimeStatus;
  group: StreamRuntimeStatus;
}

export interface DiagnosticEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'warn' | 'error';
  stage: string;
  message: string;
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

export interface LocalOrcaBot {
  id: string;
  name: string;
  dirName: string;
  agent?: string;
  purpose?: string;
}

export interface EnvironmentStatus {
  dwsFound: boolean;
  dwsResolvedPath: string;
  dwsProfiles: DwsProfileInfo[];
  selfIdentity?: DwsSelfIdentity;
  dwsError?: string;
  orcaCliResolvedPath: string;
  bots: LocalOrcaBot[];
  botToolState: BotToolAttachState;
  botToolError?: string;
  mcpUrl: string;
  mcpRunning: boolean;
  botWorkspaceId?: string;
  checkedAt: number;
}

export interface PluginConfig {
  targetBot: string;
  replyMode: ReplyMode;
  chatMode: BotChatMode;
  listenDirect: boolean;
  listenGroup: boolean;
  enableScreenshotDownload: boolean;
  maxImagesPerBatch: number;
  debounceSec: number;
  maxWaitSec?: number;
  autoStart: boolean;
  dwsPath: string;
  dwsProfile: string;
  orcaCliPath: string;
  mcpPort: number;
  ignoreConversations: string[];
  ignoreSenders: string[];
}

export interface DingTalkDeliveryRecord {
  id: string;
  batchId: string;
  scope: ChatScope;
  conversationId: string;
  openDingTalkId?: string;
  senderUserId?: string;
  targetId: string;
  senderName: string;
  content: string;
  imagePaths: string[];
  targetBot: string;
  botChatId?: string;
  status: 'delivered' | 'replied' | 'pending_reply' | 'failed';
  error?: string;
  simulated?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PendingReplyDraft {
  id: string;
  requestId?: string;
  scope: ChatScope;
  targetId: string;
  conversationId?: string;
  openDingTalkId?: string;
  senderUserId?: string;
  senderName?: string;
  botName: string;
  markdown: string;
  status: 'pending' | 'sent' | 'rejected' | 'failed';
  error?: string;
  simulated?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface EngineStateSnapshot {
  config: PluginConfig;
  env: EnvironmentStatus;
  listener: ListenerRuntimeStatus;
  deliveries: DingTalkDeliveryRecord[];
  drafts: PendingReplyDraft[];
  diagnostics: DiagnosticEntry[];
  counts: {
    pendingDrafts: number;
    deliveries: number;
  };
}

export interface StorageBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Disposable {
  dispose(): void;
}

export interface OrcaWorkerApi {
  api?: { readonly major: number; readonly minor: number };
  commands: {
    register(
      commandId: string,
      handler: (args: unknown, context?: { signal: AbortSignal }) => unknown
    ): Disposable;
  };
  events?: {
    on(event: string, handler: (payload: unknown) => void | Promise<void>): Disposable;
  };
  hooks?: {
    on(event: string, handler: (event: unknown) => unknown): Disposable;
  };
  host: {
    call(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
    has(method: string): boolean;
  };
  panels: {
    handle(
      name: string,
      handler: (input: unknown, context?: { panel: unknown; signal: AbortSignal }) => unknown
    ): Disposable;
    post(event: string, payload?: unknown, options?: { panel?: string }): void;
  };
  storage?: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    keys?(): Promise<string[]>;
  };
  settings?: {
    get(key?: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
  log(message: string): void;
}
