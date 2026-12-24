import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateToolCallGuardrail } from '../src/core/guardrails.ts';

describe('evaluateToolCallGuardrail', () => {
  it('blocks writes, DELETE SQL, POST curl, and rm on data-check while allowing SELECT with >', () => {
    const ctx = { taskKind: 'data-check' as const, riskLevel: 'L2_CONFIRM_REPLY' as const, execApproved: true, enableReadOnlyGuardrail: true };

    assert.equal(evaluateToolCallGuardrail(ctx, 'write_file', { path: 'a.txt' }).allow, false);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'psql -c "DELETE FROM orders WHERE id=1"' }).allow, false);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'curl -X POST https://api.local/reset -d "{}"' }).allow, false);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'rm -rf /tmp/data' }).allow, false);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'echo hi > report.txt' }).allow, false);

    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'psql -c "SELECT count(*) FROM orders WHERE amount > 100"' }).allow, true);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'git status' }).allow, true);
    assert.equal(evaluateToolCallGuardrail(ctx, 'read_file', { path: 'README.md' }).allow, true);
  });

  it('blocks ops-action mutations until L3 execution is approved', () => {
    const locked = { taskKind: 'ops-action' as const, riskLevel: 'L3_CONFIRM_EXEC' as const, execApproved: false, enableReadOnlyGuardrail: true };
    assert.equal(evaluateToolCallGuardrail(locked, 'bash', { command: 'systemctl restart nginx' }).allow, false);
    assert.equal(evaluateToolCallGuardrail(locked, 'write_file', { path: 'x.sh' }).allow, false);
    assert.equal(evaluateToolCallGuardrail(locked, 'read_file', { path: 'x.log' }).allow, true);

    const unlocked = { ...locked, execApproved: true };
    assert.equal(evaluateToolCallGuardrail(unlocked, 'bash', { command: 'systemctl restart nginx' }).allow, true);
  });

  it('allows normal coding in bug-fix/dev-feature but blocks force push and direct push to main', () => {
    const ctx = { taskKind: 'bug-fix' as const, riskLevel: 'L2_CONFIRM_REPLY' as const, execApproved: true, enableReadOnlyGuardrail: true };
    assert.equal(evaluateToolCallGuardrail(ctx, 'edit_file', { path: 'src/auth.ts' }).allow, true);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'git push origin fix/login-500' }).allow, true);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'git push --force origin fix/login-500' }).allow, false);
    assert.equal(evaluateToolCallGuardrail(ctx, 'bash', { command: 'git push origin main' }).allow, false);
  });
});
