import type { GuardrailCheckResult, RiskLevel, TaskKind } from '../types.ts';

export interface GuardrailContext {
  taskKind: TaskKind;
  riskLevel: RiskLevel;
  execApproved: boolean;
  enableReadOnlyGuardrail: boolean;
}

const WRITE_TOOL_RE =
  /^(?:write|edit|multiedit|write_file|edit_file|replace_file|replace_file_content|delete_file|apply_patch|notebookedit|create_file|fs_write)$/i;

const SHELL_TOOL_RE = /^(?:bash|shell|run_command|terminal|exec|execute_command|pwsh|sh|zsh)$/i;

const SQL_MUTATION_RE =
  /\b(?:INSERT\s+INTO|UPDATE\s+[\w."`]+\s+SET|DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW)|ALTER\s+TABLE|TRUNCATE\s+(?:TABLE\s+)?[\w."`]+|GRANT\s+|REVOKE\s+|CREATE\s+TABLE)\b/i;

const SHELL_MUTATION_RE =
  /(?:^|[;&|]\s*|\s)(?:rm|mv|chmod|chown|mkfs|dd)\s+|\bgit\s+(?:push|commit|reset|clean|rebase|checkout\s+--)\b|\bkubectl\s+(?:apply|delete|patch|scale|rollout|edit)\b|\bdocker\s+(?:rm|stop|kill|restart|compose\s+(?:up|down|restart))\b|\bsystemctl\s+(?:stop|restart|disable|enable)\b|\b(?:npm|pnpm|yarn)\s+(?:publish|install|uninstall)\b/i;

const SHELL_REDIRECT_WRITE_RE =
  /(?:^|[\s'"])(?:1|2)?>>?\s*(?:\/|\.\.?\/|[a-zA-Z0-9_.-]+\.(?:txt|csv|json|log|sql|md|sh|ts|js|yaml|yml))/i;

const CURL_MUTATION_RE =
  /\bcurl\b[^|;&]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s*(?:POST|PUT|PATCH|DELETE)|--data(?:-raw|-binary|-urlencode)?|\s-d\s)/i;

const FORCE_OR_MAIN_PUSH_RE =
  /\bgit\s+push\b[^|;&]*(?:--force(?:-with-lease)?|\s-f\b|\s+(?:origin\s+)?(?:main|master)(?:\s|$|[;&|]))/i;

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out);
  }
  return out;
}

function serializeInput(input: unknown): string {
  const strings = collectStrings(input);
  if (strings.length > 0) return strings.join('\n');
  if (!input || typeof input !== 'object') return '';
  try {
    return JSON.stringify(input);
  } catch {
    return '';
  }
}

export function evaluateToolCallGuardrail(
  ctx: GuardrailContext,
  tool: string,
  input: unknown
): GuardrailCheckResult {
  if (!ctx.enableReadOnlyGuardrail) {
    return { allow: true };
  }

  const toolName = String(tool || '').trim();
  const payloadText = serializeInput(input);

  // 1. data-check is strictly read-only
  if (ctx.taskKind === 'data-check') {
    if (WRITE_TOOL_RE.test(toolName)) {
      return {
        allow: false,
        reason: `oneinone 安全护栏：data-check（数据核查）任务严格只读，已拦截写入工具 ${toolName}`
      };
    }
    if (SQL_MUTATION_RE.test(payloadText)) {
      return {
        allow: false,
        reason: 'oneinone 安全护栏：data-check 任务禁止执行写库/删表 SQL 操作'
      };
    }
    if (CURL_MUTATION_RE.test(payloadText)) {
      return {
        allow: false,
        reason: 'oneinone 安全护栏：data-check 任务禁止发起非 GET 写请求'
      };
    }
    if (SHELL_MUTATION_RE.test(payloadText) || SHELL_REDIRECT_WRITE_RE.test(payloadText)) {
      return {
        allow: false,
        reason: 'oneinone 安全护栏：data-check 任务禁止执行变更或写文件命令'
      };
    }
    return { allow: true };
  }

  // 2. ops-action with L3 requires explicit approval before running mutating or shell tools
  if (ctx.taskKind === 'ops-action' && ctx.riskLevel === 'L3_CONFIRM_EXEC' && !ctx.execApproved) {
    if (
      WRITE_TOOL_RE.test(toolName) ||
      SHELL_TOOL_RE.test(toolName) ||
      SQL_MUTATION_RE.test(payloadText) ||
      SHELL_MUTATION_RE.test(payloadText) ||
      CURL_MUTATION_RE.test(payloadText)
    ) {
      return {
        allow: false,
        reason: 'oneinone 安全护栏：该操作执行任务为 L3_CONFIRM_EXEC，请先在事务收件箱批准执行计划'
      };
    }
    return { allow: true };
  }

  // 3. dev-feature & bug-fix safety belt: allow coding in worktree, forbid force push or pushing main/master directly
  if ((ctx.taskKind === 'dev-feature' || ctx.taskKind === 'bug-fix') && FORCE_OR_MAIN_PUSH_RE.test(payloadText)) {
    return {
      allow: false,
      reason: 'oneinone 安全护栏：禁止直接向 main/master 推送或执行 git push --force'
    };
  }

  return { allow: true };
}
