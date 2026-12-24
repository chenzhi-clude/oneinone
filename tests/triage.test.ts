import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { heuristicTriage, TriageEngine } from '../src/pipeline/triage.ts';
import { OrcaAgentTriageRunner } from '../src/pipeline/orca-triage.ts';
import { createDefaultConfig } from '../src/core/store.ts';
import type { MessageBatch, OrcaProjectInfo } from '../src/types.ts';

function mkBatch(text: string, images: MessageBatch['images'] = []): MessageBatch {
  const now = Date.now();
  return {
    batchId: 'b1',
    scope: 'group',
    conversationId: 'cid_1',
    senderName: '测试',
    senderOpenDingtalkId: 'od_1',
    anchorMessageId: 'm1',
    messages: [{ eventId: 'e1', scope: 'group', conversationId: 'cid_1', senderName: '测试', senderOpenDingtalkId: 'od_1', messageId: 'm1', content: text, timestamp: now }],
    combinedText: text,
    contextMessages: [],
    images,
    imageErrors: [],
    startedAt: now,
    flushedAt: now
  };
}

const projects: OrcaProjectInfo[] = [
  { id: 'p1', name: 'order-api', kind: 'git', hostId: 'local', path: '/repos/order-api' },
  { id: 'p2', name: 'crm-web', kind: 'git', hostId: 'local', path: '/repos/crm-web' }
];

describe('TriageEngine', () => {
  it('splits multi-clause message into data-check and bug-fix tasks', () => {
    const cfg = createDefaultConfig();
    const res = heuristicTriage(
      mkBatch('帮忙核查一下昨天订单对账差异，另外 order-api 登录接口报 500 超时需要修复'),
      cfg,
      projects
    );
    assert.equal(res.action, 'dispatch');
    assert.equal(res.engine, 'heuristic');
    assert.equal(res.tasks.length, 2);
    assert.equal(res.tasks[0].kind, 'data-check');
    assert.equal(res.tasks[1].kind, 'bug-fix');
    assert.equal(res.tasks[1].projectHint, 'order-api');
  });

  it('marks ops-action as L3_CONFIRM_EXEC and ignores casual chat', () => {
    const cfg = createDefaultConfig();
    const ops = heuristicTriage(mkBatch('麻烦执行重启支付回调服务'), cfg, projects);
    assert.equal(ops.action, 'dispatch');
    assert.equal(ops.tasks[0].kind, 'ops-action');
    assert.equal(ops.tasks[0].riskLevel, 'L3_CONFIRM_EXEC');
    assert.ok(ops.tasks[0].executionPlan);

    const casual = heuristicTriage(mkBatch('大家中午吃什么呀'), cfg, projects);
    assert.equal(casual.action, 'ignore');

    const digest = heuristicTriage(mkBatch('同步一下下周放假安排'), cfg, projects);
    assert.equal(digest.action, 'digest');

    const devExport = heuristicTriage(mkBatch('需求：给 crm-web 开发一个新的导出 CSV 功能'), cfg, projects);
    assert.equal(devExport.action, 'dispatch');
    assert.equal(devExport.tasks[0].kind, 'dev-feature');
    assert.equal(devExport.tasks[0].projectHint, 'crm-web');
  });

  it('uses Orca-managed agent subscription by default, passes screenshot paths, and reuses warm session', async () => {
    const cfg = createDefaultConfig();
    assert.equal(cfg.triageMode, 'orca-agent');
    const calls: string[][] = [];

    const runner = new OrcaAgentTriageRunner(async (_cmd, args) => {
      calls.push(args);
      if (args[0] === 'agent' && args[1] === 'launch') {
        return {
          stdout: JSON.stringify({
            sessionId: 'sess_triage_1',
            requestId: 'req_1',
            outcome: { kind: 'chat' }
          }),
          stderr: ''
        };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return {
          stdout: JSON.stringify({ sessionId: 'sess_triage_1', requestId: 'req_2' }),
          stderr: ''
        };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { stdout: JSON.stringify({ state: 'done', outcome: 'success' }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          stdout: JSON.stringify({
            state: 'done',
            messages: [
              {
                role: 'assistant',
                content: '```json\n{"action":"dispatch","reason":"截图显示 500 报错","tasks":[{"kind":"bug-fix","title":"修复登录 500","summary":"根据截图定位空指针","projectHint":"order-api","riskLevel":"L2_CONFIRM_REPLY"}]}\n```'
              }
            ]
          }),
          stderr: ''
        };
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    const engine = new TriageEngine({ orcaTriageRunner: runner });
    const first = await engine.triage(
      mkBatch('看截图这个报错修一下', [{ localPath: '/tmp/oneinone-media/batch_1/err.png', messageId: 'm1', source: 'direct' }]),
      cfg,
      null,
      projects,
      { triageWorkspacePath: '/repos/ops' }
    );
    assert.equal(first.engine, 'orca-agent');
    assert.equal(first.tasks[0].kind, 'bug-fix');
    assert.equal(calls[0][1], 'launch');
    assert.ok(calls[0].some(a => a.includes('/tmp/oneinone-media/batch_1/err.png')));
    assert.ok(calls[0].some(a => a.includes('禁止调用写入/执行类工具')));

    // Second call should reuse warm session via `orca agent send`
    const second = await engine.triage(mkBatch('再来一条'), cfg, null, projects, { triageWorkspacePath: '/repos/ops' });
    assert.equal(second.engine, 'orca-agent');
    assert.equal(calls.some(c => c[0] === 'agent' && c[1] === 'send'), true);

    // Fallback gracefully on failure
    let warned = false;
    const brokenRunner = new OrcaAgentTriageRunner(async () => {
      throw new Error('orca unavailable');
    });
    const fbEngine = new TriageEngine({ orcaTriageRunner: brokenRunner });
    const fb = await fbEngine.triage(mkBatch('帮忙核查昨天订单数'), cfg, null, projects, () => { warned = true; });
    assert.equal(warned, true);
    assert.equal(fb.engine, 'heuristic');
    assert.equal(fb.tasks[0].kind, 'data-check');
  });

  it('uses OpenAI-compatible response when triageMode is openai-api and falls back on error', async () => {
    const cfg = createDefaultConfig();
    cfg.triageMode = 'openai-api';
    const okEngine = new TriageEngine(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '```json\n{"action":"dispatch","reason":"明确需求","tasks":[{"kind":"dev-feature","title":"新增导出接口","summary":"给 crm-web 加 CSV 导出","projectHint":"crm-web","riskLevel":"L2_CONFIRM_REPLY"}]}\n```'
              }
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const llmRes = await okEngine.triage(mkBatch('给 crm-web 开发 CSV 导出'), cfg, 'sk-test-123456', projects);
    assert.equal(llmRes.engine, 'llm');
    assert.equal(llmRes.tasks[0].kind, 'dev-feature');
    assert.equal(llmRes.tasks[0].projectHint, 'crm-web');

    let warned = false;
    const failEngine = new TriageEngine(async () => new Response('boom', { status: 500 }));
    const fbRes = await failEngine.triage(
      mkBatch('帮忙核查一下今天订单数'),
      cfg,
      'sk-test-123456',
      projects,
      () => { warned = true; }
    );
    assert.equal(warned, true);
    assert.equal(fbRes.engine, 'heuristic');
    assert.equal(fbRes.tasks[0].kind, 'data-check');
  });
});
