import { execFile as nodeExecFile } from 'node:child_process';
import type { ExecFileFn } from '../dws/client.ts';
import { redactSecrets } from '../core/store.ts';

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
          reject(new Error(redactSecrets(stderr?.trim() || err.message)));
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function asString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function safeJsonParse(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function normalizeSessionId(raw: string): string {
  if (!raw) return '';
  return raw.startsWith('orca_session_id:') ? raw : `orca_session_id:${raw}`;
}

function extractLaunchIds(parsed: unknown): { sessionId: string; requestId: string; isTerminalOnly: boolean } {
  const obj = asRecord(parsed);
  if (!obj) return { sessionId: '', requestId: '', isTerminalOnly: false };
  const outcome = asRecord(obj.outcome);
  const result = asRecord(obj.result);

  const rawSession = asString(
    obj.sessionId ||
      obj.session_id ||
      obj.orcaSessionId ||
      obj.id ||
      outcome?.sessionId ||
      outcome?.session_id ||
      result?.sessionId ||
      result?.session_id
  );
  const requestId = asString(
    obj.requestId ||
      obj.request_id ||
      outcome?.requestId ||
      outcome?.request_id ||
      result?.requestId ||
      result?.request_id
  );
  const kind = asString(outcome?.kind || obj.kind).toLowerCase();
  const isTerminalOnly = kind === 'terminal';

  return { sessionId: normalizeSessionId(rawSession), requestId, isTerminalOnly };
}

function extractAssistantText(parsed: unknown): { text: string; state: string } {
  if (typeof parsed === 'string') {
    return { text: parsed.trim(), state: 'done' };
  }
  const obj = asRecord(parsed);
  if (!obj) return { text: '', state: '' };
  const state = asString(obj.state || asRecord(obj.result)?.state).toLowerCase();

  const direct = asString(obj.reply || obj.text || obj.content || obj.output);
  if (direct) return { text: direct, state };

  const messages = Array.isArray(obj.messages)
    ? obj.messages
    : Array.isArray(obj.turns)
      ? obj.turns
      : Array.isArray(asRecord(obj.result)?.messages)
        ? ((asRecord(obj.result)?.messages) as unknown[])
        : [];

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = asRecord(messages[i]);
    if (!m) continue;
    const role = asString(m.role || m.sender || m.type).toLowerCase();
    if (role && role !== 'assistant' && role !== 'bot' && role !== 'model' && role !== 'agent') continue;
    const txt = asString(m.content || m.text || m.reply || m.output);
    if (txt) return { text: txt, state };
    if (Array.isArray(m.content)) {
      const joined = m.content
        .map(part => (typeof part === 'string' ? part : asString(asRecord(part)?.text)))
        .filter(Boolean)
        .join('\n')
        .trim();
      if (joined) return { text: joined, state };
    }
  }

  return { text: '', state };
}

export interface OrcaTriageRunOptions {
  orcaCliPath: string;
  agent: string;
  model?: string;
  workspacePath?: string;
  prompt: string;
  timeoutSec?: number;
}

export class OrcaAgentTriageRunner {
  private readonly execFileFn: ExecFileFn;
  private cachedSession: { key: string; sessionId: string } | null = null;

  constructor(execFileFn?: ExecFileFn) {
    this.execFileFn = execFileFn ?? defaultExecFile;
  }

  resetSession(): void {
    this.cachedSession = null;
  }

  getCachedSessionId(): string | null {
    return this.cachedSession?.sessionId ?? null;
  }

  async runPrompt(opts: OrcaTriageRunOptions): Promise<string> {
    const cli = opts.orcaCliPath || 'orca';
    const agent = (opts.agent || 'claude').trim();
    const model = (opts.model || '').trim();
    const workspacePath = (opts.workspacePath || '').trim();
    const timeoutSec = Math.max(10, Math.min(180, opts.timeoutSec ?? 60));
    const cacheKey = `${agent}|${model}|${workspacePath}`;

    let sessionId = '';
    let requestId = '';
    let reused = false;

    // 1. Try reusing warm chat session via `orca agent send`
    if (this.cachedSession && this.cachedSession.key === cacheKey) {
      try {
        const { stdout } = await this.execFileFn(
          cli,
          ['agent', 'send', this.cachedSession.sessionId, opts.prompt, '--json'],
          Math.min(30_000, timeoutSec * 1000)
        );
        const ids = extractLaunchIds(safeJsonParse(stdout));
        sessionId = ids.sessionId || this.cachedSession.sessionId;
        requestId = ids.requestId;
        reused = true;
      } catch {
        this.cachedSession = null;
      }
    }

    // 2. Launch fresh session via `orca agent launch`
    if (!reused) {
      const launchArgs = ['agent', 'launch', '--agent', agent];
      if (model) launchArgs.push('--model', model);
      if (workspacePath) launchArgs.push('--worktree', `path:${workspacePath}`);
      launchArgs.push('--prompt', opts.prompt, '--json');

      const { stdout } = await this.execFileFn(cli, launchArgs, Math.min(45_000, timeoutSec * 1000));
      const ids = extractLaunchIds(safeJsonParse(stdout));
      sessionId = ids.sessionId;
      requestId = ids.requestId;
      if (!sessionId) {
        throw new Error('orca agent launch 未返回 sessionId');
      }
      if (!ids.isTerminalOnly) {
        this.cachedSession = { key: cacheKey, sessionId };
      }
    }

    // 3. Wait for turn completion when requestId is returned
    if (requestId) {
      const { stdout: waitOut } = await this.execFileFn(
        cli,
        ['agent', 'wait', requestId, '--timeout', String(timeoutSec), '--json'],
        (timeoutSec + 10) * 1000
      );
      const waitObj = asRecord(safeJsonParse(waitOut));
      const waitState = asString(waitObj?.state || waitObj?.status || waitObj?.outcome).toLowerCase();
      if (waitState === 'fenced' || waitState === 'refused') {
        this.cachedSession = null;
        throw new Error(`Orca 分诊会话不可用 (${waitState})`);
      }
      if (waitState === 'timed_out') {
        throw new Error('Orca 分诊响应超时');
      }
      const { stdout: readOut } = await this.execFileFn(
        cli,
        ['agent', 'read', sessionId, '--limit', '4', '--json'],
        15_000
      );
      const { text } = extractAssistantText(safeJsonParse(readOut) ?? readOut);
      if (!text) {
        throw new Error('orca agent read 未返回助手回复');
      }
      return text;
    }

    // 4. Fallback short poll on `orca agent read` if launch returned no requestId
    const deadline = Date.now() + timeoutSec * 1000;
    let lastText = '';
    while (Date.now() < deadline) {
      const { stdout: readOut } = await this.execFileFn(
        cli,
        ['agent', 'read', sessionId, '--limit', '4', '--json'],
        15_000
      );
      const parsed = safeJsonParse(readOut) ?? readOut;
      const { text, state } = extractAssistantText(parsed);
      if (text) lastText = text;
      if (state === 'done' && lastText) return lastText;
      if (!state && lastText) return lastText;
      await new Promise(r => setTimeout(r, 1000));
    }

    if (lastText) return lastText;
    throw new Error('Orca 分诊读取回复超时');
  }
}
