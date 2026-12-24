import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ChildProcess } from 'node:child_process';
import type {
  ChatScope,
  ContextMessage,
  DingTalkImEvent,
  DwsProfileInfo,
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

function defaultExecFile(
  cmd: string,
  args: string[],
  timeoutMs: number,
  cwd?: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, ...(cwd ? { cwd } : {}) },
      (err, stdout, stderr) => {
        if (err) {
          const message = redactSecrets(stderr?.trim() || err.message);
          reject(new Error(message));
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

function defaultSpawn(cmd: string, args: string[]): ChildProcess {
  return nodeSpawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

export class DwsClient {
  private readonly execFileFn: ExecFileFn;

  constructor(execFileFn?: ExecFileFn) {
    this.execFileFn = execFileFn ?? defaultExecFile;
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
      this.stopStream('direct');
    }

    if (opts.listenGroup) {
      this.startStream('group');
    } else {
      this.stopStream('group');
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
    ms.status = { ...ms.status, state: 'starting', lastError: undefined, nextRetryAt: undefined };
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
          ms.status.subscribeId = sig.subscribeId;
          ms.status.retriesUsed = 0;
          ms.status.lastError = undefined;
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
        ms.status.nextRetryAt = undefined;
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

  private async stopStream(scope: ChatScope): Promise<void> {
    const ms = this.streams[scope];
    this.clearRetryTimer(ms);
    const proc = ms.proc;
    if (!proc) {
      ms.status.state = 'stopped';
      ms.status.nextRetryAt = undefined;
      return;
    }

    await new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        ms.proc = null;
        ms.status.state = 'stopped';
        ms.status.nextRetryAt = undefined;
        resolve();
      };

      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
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
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        done();
      }
    });
  }
}
