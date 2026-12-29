import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import type { ChildProcess } from 'node:child_process';
import type {
  ChatScope,
  ContextMessage,
  DingTalkImEvent,
  DwsProfileInfo,
  DwsSelfIdentity,
  ListenerRuntimeStatus,
  StreamRuntimeStatus
} from '../types.ts';
import { redactSecrets } from '../core/store.ts';
import { buildDwsListenArgs, buildDwsReplyArgs, parseDwsNdjsonLine, parseDwsStderrLine } from './parser.ts';
import type { DwsReplyTarget } from './parser.ts';

export type ExecFileFn = (
  cmd: string,
  args: string[],
  timeoutMs: number,
  cwd?: string
) => Promise<{ stdout: string; stderr: string }>;

export type SpawnFn = (cmd: string, args: string[]) => ChildProcess;

export interface ResolveDwsBinaryOptions {
  platform?: string;
  homeDir?: string;
  envPath?: string;
  localAppData?: string;
  isExecutable?: (filePath: string) => boolean;
}

export function isExecutableFile(filePath: string, platform: string = process.platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    const mode = platform === 'win32' ? constants.F_OK : constants.X_OK;
    accessSync(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

export function expandHomePath(rawPath: string, homeDir: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

function splitEnvPath(envPath: string, platform: string): string[] {
  const sep = platform === 'win32' ? ';' : delimiter;
  return envPath
    .split(sep)
    .map(part => part.trim())
    .filter(Boolean);
}

export function resolveDwsBinary(
  configuredPath: string = '',
  options: ResolveDwsBinaryOptions = {}
): string | null {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const envPath = options.envPath ?? process.env.PATH ?? '';
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA ?? '';
  const check = options.isExecutable ?? ((p: string) => isExecutableFile(p, platform));
  const joinPath = platform === 'win32' ? (...parts: string[]) => parts.join('\\').replace(/\\+/g, '\\') : join;

  const extraDirs =
    platform === 'win32'
      ? [
          joinPath(homeDir, '.local', 'bin'),
          ...(localAppData ? [joinPath(localAppData, 'dws'), joinPath(localAppData, 'Programs', 'dws')] : []),
          joinPath(homeDir, 'bin')
        ]
      : [joinPath(homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];

  const searchDirs = [...splitEnvPath(envPath, platform), ...extraDirs];
  const defaultNames = platform === 'win32' ? ['dws.exe', 'dws.cmd', 'dws'] : ['dws'];

  const trimmed = configuredPath.trim();
  if (trimmed) {
    const expanded = expandHomePath(trimmed, homeDir);
    if (isAbsolute(expanded) || /^[A-Za-z]:\\/.test(expanded) || hasPathSeparator(expanded)) {
      return check(expanded) ? expanded : null;
    }
    const candidateNames =
      platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(expanded)
        ? [`${expanded}.exe`, `${expanded}.cmd`, expanded]
        : [expanded];
    for (const dir of searchDirs) {
      for (const name of candidateNames) {
        const candidate = joinPath(dir, name);
        if (check(candidate)) return candidate;
      }
    }
    return null;
  }

  for (const dir of searchDirs) {
    for (const name of defaultNames) {
      const candidate = joinPath(dir, name);
      if (check(candidate)) return candidate;
    }
  }
  return null;
}

export interface ResolveOrcaBinaryOptions {
  env?: Record<string, string | undefined>;
  platform?: string;
  homeDir?: string;
  execPath?: string;
  cwd?: string;
  isExecutable?: (filePath: string) => boolean;
  exists?: (filePath: string) => boolean;
}

const ORCA_OPTION_KEYS = new Set([
  'env',
  'platform',
  'homeDir',
  'execPath',
  'cwd',
  'isExecutable',
  'exists'
]);

function readEnvValue(
  env: Record<string, string | undefined>,
  key: string,
  platform: string
): string {
  const direct = env[key];
  if (typeof direct === 'string') return direct;
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && typeof v === 'string') return v;
    }
  }
  return '';
}

export function buildCleanChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const compare = platform === 'win32' ? key.toUpperCase() : key;
    if (compare === 'ELECTRON_RUN_AS_NODE' || compare === 'BUN_BE_BUN') continue;
    env[key] = value;
  }
  return env;
}

function isWindowsDesktopOrcaApp(
  candidatePath: string,
  execPath: string,
  existsFn: (p: string) => boolean
): boolean {
  const trimmed = candidatePath.trim().replace(/^"(.*)"$/, '$1');
  if (!trimmed) return false;
  if (win32.basename(trimmed).toLowerCase() !== 'orca.exe') return false;
  const candidateDir = win32.dirname(trimmed).toLowerCase();
  if (execPath && candidateDir === win32.dirname(execPath).toLowerCase()) {
    return true;
  }
  return existsFn(win32.join(win32.dirname(trimmed), 'resources', 'app.asar'));
}

export function resolveOrcaBinary(
  configuredPath: string = '',
  envOrOptions: Record<string, string | undefined> | ResolveOrcaBinaryOptions = process.env
): string {
  const isOptionsObj =
    Boolean(envOrOptions) &&
    typeof envOrOptions === 'object' &&
    Object.keys(envOrOptions).some(k => ORCA_OPTION_KEYS.has(k));

  const opts: ResolveOrcaBinaryOptions = isOptionsObj
    ? (envOrOptions as ResolveOrcaBinaryOptions)
    : { env: envOrOptions as Record<string, string | undefined> };

  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir =
    opts.homeDir ??
    (readEnvValue(env, 'USERPROFILE', platform) || readEnvValue(env, 'HOME', platform) || homedir());
  const execPath = opts.execPath ?? process.execPath;
  const cwd = opts.cwd ?? process.cwd();
  const check = opts.isExecutable ?? ((p: string) => isExecutableFile(p, platform));
  const existsFn = opts.exists ?? existsSync;

  const trimmed = configuredPath.trim();
  if (trimmed) return expandHomePath(trimmed, homeDir);

  const fromEnv = readEnvValue(env, 'ORCA_CLI_COMMAND', platform).trim();
  if (fromEnv) {
    if (platform !== 'win32' || !isWindowsDesktopOrcaApp(fromEnv, execPath, existsFn)) {
      return fromEnv;
    }
  }

  const envPath = readEnvValue(env, 'PATH', platform);
  const pathDirs = splitEnvPath(envPath, platform);

  if (platform === 'win32') {
    const candidates: string[] = [];
    const addWinBinDir = (dir: string) => {
      if (!dir) return;
      candidates.push(win32.join(dir, 'orca.exe'), win32.join(dir, 'orca.cmd'));
    };

    if (execPath) addWinBinDir(win32.join(win32.dirname(execPath), 'resources', 'bin'));
    if (cwd) addWinBinDir(win32.join(cwd, 'resources', 'bin'));
    for (const dir of pathDirs) {
      addWinBinDir(dir);
    }
    const localAppData = readEnvValue(env, 'LOCALAPPDATA', platform);
    if (localAppData) {
      addWinBinDir(win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin'));
      addWinBinDir(win32.join(localAppData, 'orca', 'resources', 'bin'));
    }
    if (homeDir) {
      addWinBinDir(win32.join(homeDir, '.local', 'bin'));
    }

    for (const candidate of candidates) {
      if (isWindowsDesktopOrcaApp(candidate, execPath, existsFn)) continue;
      if (check(candidate)) return candidate;
    }
    return 'orca';
  }

  const candidates: string[] = [];
  const cliBinDir = readEnvValue(env, 'ORCA_CLI_BIN_DIR', platform).trim();
  if (platform === 'darwin') {
    if (cliBinDir) candidates.push(join(cliBinDir, 'orca'));
    for (const dir of pathDirs) candidates.push(join(dir, 'orca'));
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(homeDir, '.local', 'bin', 'orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    );
  } else {
    if (cliBinDir) candidates.push(join(cliBinDir, 'orca'));
    for (const dir of pathDirs) {
      candidates.push(join(dir, 'orca-ide'), join(dir, 'orca'));
    }
    candidates.push(
      join(homeDir, '.local', 'bin', 'orca-ide'),
      join(homeDir, '.local', 'bin', 'orca'),
      '/usr/local/bin/orca-ide',
      '/usr/local/bin/orca'
    );
  }

  for (const candidate of candidates) {
    if (check(candidate)) return candidate;
  }

  return 'orca';
}

function needsWindowsShell(cmd: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
}

function formatCliError(err: Error, stdout?: string, stderr?: string): string {
  const stdErrText = String(stderr ?? '').trim();
  const stdOutText = String(stdout ?? '').trim();

  for (const raw of [stdErrText, stdOutText]) {
    if (!raw || !raw.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const nested =
        parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      const parts: string[] = [];
      for (const key of ['message', 'hint', 'reason', 'code', 'upstream_code', 'stage']) {
        const val = nested[key] ?? parsed[key];
        if (typeof val === 'string' && val.trim() && !parts.includes(val.trim())) {
          parts.push(val.trim());
        }
      }
      const details = nested.details ?? parsed.details;
      if (details && typeof details === 'object' && Object.keys(details).length > 0) {
        parts.push(`details=${JSON.stringify(details)}`);
      }
      if (parts.length > 0) {
        return redactSecrets(parts.join(' | '));
      }
    } catch {
      // fall through to plain text
    }
  }

  const combined = [stdErrText, stdOutText].filter(Boolean).join(' | ');
  return redactSecrets(combined || err.message);
}

export function parseSelfIdentityResponse(raw: unknown): DwsSelfIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  let candidate: Record<string, unknown> | null = null;
  if (Array.isArray(obj.result) && obj.result.length > 0 && obj.result[0] && typeof obj.result[0] === 'object') {
    const first = obj.result[0] as Record<string, unknown>;
    candidate =
      first.orgEmployeeModel && typeof first.orgEmployeeModel === 'object'
        ? (first.orgEmployeeModel as Record<string, unknown>)
        : first;
  } else if (obj.orgEmployeeModel && typeof obj.orgEmployeeModel === 'object') {
    candidate = obj.orgEmployeeModel as Record<string, unknown>;
  } else if (obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)) {
    const res = obj.result as Record<string, unknown>;
    candidate =
      res.orgEmployeeModel && typeof res.orgEmployeeModel === 'object'
        ? (res.orgEmployeeModel as Record<string, unknown>)
        : res;
  } else if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    const data = obj.data as Record<string, unknown>;
    candidate =
      data.orgEmployeeModel && typeof data.orgEmployeeModel === 'object'
        ? (data.orgEmployeeModel as Record<string, unknown>)
        : data;
  } else {
    candidate = obj;
  }

  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const val = candidate?.[k];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
    return '';
  };

  const userId = pick('userId', 'userid', 'user_id');
  const openDingTalkId = pick('openDingTalkId', 'open_dingtalk_id');
  const unionId = pick('unionId', 'union_id');
  const name = pick('name', 'nick', 'displayName', 'display_name');

  if (!userId && !openDingTalkId && !unionId && !name) return null;
  return {
    ...(userId ? { userId } : {}),
    ...(openDingTalkId ? { openDingTalkId } : {}),
    ...(unionId ? { unionId } : {}),
    ...(name ? { name } : {})
  };
}

export function defaultExecFile(
  cmd: string,
  args: string[],
  timeoutMs: number,
  cwd?: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        cwd: cwd || tmpdir(),
        env: buildCleanChildEnv(),
        ...(needsWindowsShell(cmd) ? { shell: true } : {})
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(formatCliError(err, String(stdout ?? ''), String(stderr ?? ''))));
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

function defaultSpawn(cmd: string, args: string[]): ChildProcess {
  return nodeSpawn(cmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    cwd: tmpdir(),
    env: buildCleanChildEnv(),
    ...(needsWindowsShell(cmd) ? { shell: true } : {})
  });
}

export class DwsClient {
  private readonly execFileFn: ExecFileFn;

  constructor(execFileFn?: ExecFileFn) {
    this.execFileFn = execFileFn ?? defaultExecFile;
  }

  async getSelfIdentity(dwsPath: string, profile: string = ''): Promise<DwsSelfIdentity | null> {
    const args: string[] = [];
    if (profile.trim()) args.push('--profile', profile.trim());
    args.push('contact', 'user', 'me', '-f', 'json');
    try {
      const { stdout } = await this.execFileFn(dwsPath, args, 8000);
      return parseSelfIdentityResponse(JSON.parse(stdout));
    } catch {
      return null;
    }
  }

  async listProfiles(dwsPath: string): Promise<DwsProfileInfo[]> {
    try {
      const { stdout } = await this.execFileFn(dwsPath, ['profile', 'list', '-f', 'json'], 8000);
      const parsed = JSON.parse(stdout) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { profiles?: unknown[] }).profiles)
          ? (parsed as { profiles: unknown[] }).profiles
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown[] }).data)
            ? (parsed as { data: unknown[] }).data
            : [];
      return list
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map(item => {
          const id = String(item.profile || item.id || item.name || '').trim();
          const name = String(item.display_name || item.name || item.corp_name || id).trim();
          return { id, name, isDefault: Boolean(item.default || item.is_default || item.active) };
        })
        .filter(p => Boolean(p.id));
    } catch {
      return [];
    }
  }

  async checkHealth(
    dwsPath: string,
    profile: string = ''
  ): Promise<{ ok: boolean; profiles: DwsProfileInfo[]; error?: string }> {
    const args: string[] = [];
    if (profile.trim()) args.push('--profile', profile.trim());
    args.push('profile', 'list', '-f', 'json');
    try {
      const { stdout } = await this.execFileFn(dwsPath, args, 8000);
      const parsed = JSON.parse(stdout) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { profiles?: unknown[] }).profiles)
          ? (parsed as { profiles: unknown[] }).profiles
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown[] }).data)
            ? (parsed as { data: unknown[] }).data
            : [];
      const profiles = list
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map(item => {
          const id = String(item.profile || item.id || item.name || '').trim();
          const name = String(item.display_name || item.name || item.corp_name || id).trim();
          return { id, name, isDefault: Boolean(item.default || item.is_default || item.active) };
        })
        .filter(p => Boolean(p.id));
      return { ok: true, profiles };
    } catch (firstErr) {
      try {
        await this.execFileFn(dwsPath, ['--version'], 5000);
        return {
          ok: true,
          profiles: [],
          error: redactSecrets(firstErr instanceof Error ? firstErr.message : String(firstErr))
        };
      } catch (err) {
        return {
          ok: false,
          profiles: [],
          error: redactSecrets(err instanceof Error ? err.message : String(err))
        };
      }
    }
  }

  async fetchRecentMessages(
    dwsPath: string,
    profile: string,
    conversationId: string,
    limit: number = 8
  ): Promise<ContextMessage[]> {
    if (!conversationId) return [];
    const args: string[] = [];
    if (profile.trim()) args.push('--profile', profile.trim());
    args.push(
      'chat',
      '+chat-messages',
      '--group',
      conversationId,
      '--no-reactions',
      '--limit',
      String(Math.max(1, Math.min(20, limit))),
      '-f',
      'json'
    );
    try {
      const { stdout } = await this.execFileFn(dwsPath, args, 10_000);
      const parsed = JSON.parse(stdout) as unknown;
      const rows = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { messages?: unknown[] }).messages)
          ? (parsed as { messages: unknown[] }).messages
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown[] }).data)
            ? (parsed as { data: unknown[] }).data
            : [];
      return rows
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .map(m => ({
          senderName: String(m.sender || m.sender_name || m.senderName || '成员'),
          content: String(typeof m.content === 'string' ? m.content : m.text || '').trim(),
          timestamp: Number(m.create_time ?? m.timestamp ?? Date.now())
        }))
        .filter(m => Boolean(m.content))
        .slice(-limit);
    } catch {
      return [];
    }
  }

  async sendReply(
    dwsPath: string,
    profile: string,
    target: DwsReplyTarget,
    content: string,
    useQuoteReply: boolean = false
  ): Promise<{ args: string[]; stdout: string }> {
    const args = buildDwsReplyArgs(target, content, profile, useQuoteReply);
    const { stdout } = await this.execFileFn(dwsPath, args, 15_000);
    return { args, stdout };
  }
}

export interface DwsSupervisorCallbacks {
  onEvent: (event: DingTalkImEvent) => void;
  onStatusChange: (status: ListenerRuntimeStatus) => void;
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface ManagedStream {
  scope: ChatScope;
  proc: ChildProcess | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  lastRetryable: 'true' | 'false' | 'unknown';
  lastRetryAfterSec?: number;
  terminalHold: boolean;
  status: StreamRuntimeStatus;
}

function emptyStreamStatus(): StreamRuntimeStatus {
  return { state: 'stopped', retriesUsed: 0 };
}

export class DwsListenerSupervisor {
  private readonly spawnFn: SpawnFn;
  private readonly callbacks: DwsSupervisorCallbacks;
  private running = false;
  private dwsPath = 'dws';
  private profile = '';
  private readonly streams: Record<ChatScope, ManagedStream>;

  constructor(callbacks: DwsSupervisorCallbacks, spawnFn?: SpawnFn) {
    this.callbacks = callbacks;
    this.spawnFn = spawnFn ?? defaultSpawn;
    this.streams = {
      direct: { scope: 'direct', proc: null, retryTimer: null, lastRetryable: 'unknown', terminalHold: false, status: emptyStreamStatus() },
      group: { scope: 'group', proc: null, retryTimer: null, lastRetryable: 'unknown', terminalHold: false, status: emptyStreamStatus() }
    };
  }

  getStatus(): ListenerRuntimeStatus {
    return {
      running: this.running,
      direct: { ...this.streams.direct.status },
      group: { ...this.streams.group.status }
    };
  }

  start(opts: { dwsPath: string; profile: string; listenDirect: boolean; listenGroup: boolean }): void {
    this.dwsPath = opts.dwsPath || 'dws';
    this.profile = opts.profile || '';
    this.running = opts.listenDirect || opts.listenGroup;

    if (opts.listenDirect) {
      this.startStream('direct');
    } else {
      void this.stopStream('direct');
    }

    if (opts.listenGroup) {
      this.startStream('group');
    } else {
      void this.stopStream('group');
    }

    this.emitStatus();
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.all([this.stopStream('direct'), this.stopStream('group')]);
    this.emitStatus();
  }

  private emitStatus(): void {
    this.callbacks.onStatusChange(this.getStatus());
  }

  private clearRetryTimer(ms: ManagedStream): void {
    if (ms.retryTimer) {
      clearTimeout(ms.retryTimer);
      ms.retryTimer = null;
    }
  }

  private startStream(scope: ChatScope): void {
    const ms = this.streams[scope];
    this.clearRetryTimer(ms);
    if (ms.proc) return;

    ms.lastRetryable = 'unknown';
    ms.lastRetryAfterSec = undefined;
    ms.terminalHold = false;
    ms.status = {
      state: 'starting',
      retriesUsed: ms.status.retriesUsed,
      ...(ms.status.subscribeId ? { subscribeId: ms.status.subscribeId } : {}),
      ...(ms.status.lastReadyAt !== undefined ? { lastReadyAt: ms.status.lastReadyAt } : {}),
      ...(ms.status.lastEventAt !== undefined ? { lastEventAt: ms.status.lastEventAt } : {})
    };
    this.emitStatus();

    const args = buildDwsListenArgs(scope, this.profile);
    let proc: ChildProcess;
    try {
      proc = this.spawnFn(this.dwsPath, args);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      ms.status = { ...ms.status, state: 'error', lastError: msg };
      this.callbacks.onLog('error', `[${scope}] 启动 dws 监听失败: ${msg}`);
      this.emitStatus();
      return;
    }

    ms.proc = proc;
    this.callbacks.onLog('info', `[${scope}] 正在启动监听: ${this.dwsPath} ${args.join(' ')}`);

    if (proc.stdout) {
      const rlOut = createInterface({ input: proc.stdout });
      rlOut.on('line', line => {
        const event = parseDwsNdjsonLine(line, scope);
        if (event) {
          ms.status.lastEventAt = Date.now();
          this.callbacks.onEvent(event);
        }
      });
    }

    if (proc.stderr) {
      const rlErr = createInterface({ input: proc.stderr });
      rlErr.on('line', line => {
        const sig = parseDwsStderrLine(line);
        if (sig.ready) {
          ms.status.state = 'ready';
          ms.status.lastReadyAt = Date.now();
          if (sig.subscribeId) {
            ms.status.subscribeId = sig.subscribeId;
          } else {
            delete ms.status.subscribeId;
          }
          ms.status.retriesUsed = 0;
          delete ms.status.lastError;
          delete ms.status.nextRetryAt;
          this.callbacks.onLog('info', `[${scope}] 监听已就绪${sig.subscribeId ? ` (${sig.subscribeId})` : ''}`);
          this.emitStatus();
        }
        if (sig.retryable) ms.lastRetryable = sig.retryable;
        if (sig.retryAfterSeconds !== undefined) ms.lastRetryAfterSec = sig.retryAfterSeconds;
        if (sig.terminalHold) {
          ms.terminalHold = true;
          ms.status.state = 'cooldown';
          ms.status.lastError = 'dws 触发 terminal_hold 保护，已停止重试（避免绕过保护）';
          this.callbacks.onLog('error', `[${scope}] ${ms.status.lastError}`);
          this.emitStatus();
        } else if (sig.cooldown) {
          ms.status.state = 'cooldown';
          ms.status.lastError = redactSecrets(line.trim());
          this.callbacks.onLog('warn', `[${scope}] dws cooldown: ${ms.status.lastError}`);
          this.emitStatus();
        }
      });
    }

    proc.on('error', err => {
      const msg = redactSecrets(err.message);
      ms.status.lastError = msg;
      this.callbacks.onLog('error', `[${scope}] dws 进程异常: ${msg}`);
    });

    proc.on('close', (code, signal) => {
      if (ms.proc !== proc) return;
      ms.proc = null;

      if (!this.running) {
        ms.status.state = 'stopped';
        delete ms.status.nextRetryAt;
        this.emitStatus();
        return;
      }

      if (ms.terminalHold) {
        ms.status.state = 'cooldown';
        this.emitStatus();
        return;
      }

      // Honor DWS 0/2/1 retry budget
      const maxAdditional = ms.lastRetryable === 'false' ? 0 : ms.lastRetryable === 'true' ? 2 : 1;
      if (ms.status.retriesUsed >= maxAdditional) {
        ms.status.state = 'error';
        ms.status.lastError = ms.status.lastError || `监听退出 (code=${code}, signal=${signal})，已达到重试上限 (${maxAdditional})`;
        this.callbacks.onLog('error', `[${scope}] ${ms.status.lastError}`);
        this.emitStatus();
        return;
      }

      const backoffSec =
        ms.lastRetryAfterSec && ms.lastRetryAfterSec > 0
          ? ms.lastRetryAfterSec
          : ms.status.retriesUsed === 0
            ? 5
            : 15;
      ms.status.retriesUsed += 1;
      ms.status.state = 'reconnecting';
      ms.status.nextRetryAt = Date.now() + backoffSec * 1000;
      this.callbacks.onLog(
        'warn',
        `[${scope}] 监听退出 (code=${code})，按 DWS 0/2/1 策略将在 ${backoffSec}s 后第 ${ms.status.retriesUsed}/${maxAdditional} 次重试`
      );
      this.emitStatus();

      ms.retryTimer = setTimeout(() => {
        ms.retryTimer = null;
        if (this.running) {
          this.startStream(scope);
        }
      }, backoffSec * 1000);
    });
  }

  private terminateProcess(proc: ChildProcess): void {
    if (process.platform === 'win32') {
      proc.kill();
    } else {
      proc.kill('SIGTERM');
    }
  }

  private async stopStream(scope: ChatScope): Promise<void> {
    const ms = this.streams[scope];
    this.clearRetryTimer(ms);
    const proc = ms.proc;
    if (!proc) {
      ms.status.state = 'stopped';
      delete ms.status.nextRetryAt;
      return;
    }

    await new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        ms.proc = null;
        ms.status.state = 'stopped';
        delete ms.status.nextRetryAt;
        resolve();
      };

      const timer = setTimeout(() => {
        try {
          this.terminateProcess(proc);
        } catch {
          // ignore
        }
        done();
      }, 2500);

      proc.once('close', () => {
        clearTimeout(timer);
        done();
      });

      try {
        this.terminateProcess(proc);
      } catch {
        clearTimeout(timer);
        done();
      }
    });
  }
}
