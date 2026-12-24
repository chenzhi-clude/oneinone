import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OneInOneEngine } from '../src/core/engine.ts';
import { MemoryStorageBackend } from '../src/core/store.ts';
import { DwsClient } from '../src/dws/client.ts';
import { DwsMediaDownloader } from '../src/dws/media.ts';
import { OrcaDispatcher } from '../src/orca/dispatcher.ts';
import { OrcaAgentTriageRunner } from '../src/pipeline/orca-triage.ts';
import { TriageEngine } from '../src/pipeline/triage.ts';
import type { OrcaWorkerApi } from '../src/types.ts';

function createHarness(opts?: {
  triageEngine?: TriageEngine;
  mediaDownloader?: DwsMediaDownloader;
}) {
  const sentReplies: string[][] = [];
  const launched: Array<{ method: string; params: Record<string, unknown> }> = [];
  const statusUpdates: Array<Record<string, unknown>> = [];

  const orca: OrcaWorkerApi = {
    api: { major: 1, minor: 9 },
    host: {
      has(m: string) {
        return ['project.list', 'workspace.list', 'workspace.create', 'agent.launch', 'terminal.read', 'notifications.show', 'statusBar.update'].includes(m);
      },
      async call(method: string, params: Record<string, unknown> = {}) {
        launched.push({ method, params });
        if (method === 'project.list') {
          return { projects: [{ id: 'p-order', name: 'order-api', kind: 'git', hostId: 'local', path: '/repos/order-api' }] };
        }
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'default', path: '/repos/default', branch: null, hostId: 'local' }] };
        }
        if (method === 'workspace.create') {
          return { workspaceId: 'wt-bug-1', terminalId: 'term-bug-1' };
        }
        if (method === 'agent.launch') {
          return { terminalId: `term-op-${launched.length}` };
        }
        if (method === 'terminal.read') {
          return { lines: ['done', '=== REPLY_DRAFT ===', '核查结果一致。', '=== END_REPLY_DRAFT ==='] };
        }
        if (method === 'statusBar.update') {
          statusUpdates.push(params);
        }
        return { ok: true };
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    panels: { handle: () => ({ dispose() {} }), post: () => {} },
    log: () => {}
  };

  const dws = new DwsClient(async (_cmd, args) => {
    if (args.includes('+messages-send')) {
      sentReplies.push(args);
      return { stdout: '{}', stderr: '' };
    }
    return { stdout: '[]', stderr: '' };
  });

  const dispatcher = new OrcaDispatcher(orca, dws, async () => ({ stdout: '[]', stderr: '' }));
  const engine = new OneInOneEngine({
    orca,
    storage: new MemoryStorageBackend(),
    getTriageApiKey: async () => null,
    setTriageApiKey: async () => {},
    dwsClient: dws,
    dispatcher,
    triageEngine: opts?.triageEngine,
    mediaDownloader: opts?.mediaDownloader
  });

  return { engine, sentReplies, launched, statusUpdates };
}

describe('OneInOneEngine integration', () => {
  it('routes bug-fix to git worktree, enforces guardrails, and completes L2 reply flow', async () => {
    const { engine, sentReplies, launched } = createHarness();
    await engine.init({ triageMode: 'heuristic' });

    // Non-tracked terminal must pass hook untouched
    assert.equal(engine.handleToolBeforeHook({ agent: 'claude', workspaceId: 'ws-other', terminalId: 'unrelated', tool: 'bash', input: { command: 'rm -rf tmp' } }), undefined);

    engine.handleIncomingEvent(
      {
        eventId: 'e-data',
        scope: 'direct',
        conversationId: 'cid_dm_1',
        senderName: '王姐',
        senderOpenDingtalkId: 'od_wang',
        messageId: 'm_1',
        content: '帮我核查一下昨天订单数',
        timestamp: Date.now()
      },
      { immediate: true }
    );
    await new Promise(r => setTimeout(r, 30));

    const dataTask = engine.getSnapshot().tasks.find(t => t.kind === 'data-check');
    assert.ok(dataTask?.orcaTerminalId);
    assert.equal(launched.some(c => c.method === 'agent.launch'), true);

    // Sync deny on data-check mutation
    const deny = engine.handleToolBeforeHook({
      agent: 'claude',
      workspaceId: dataTask.orcaWorkspaceId ?? null,
      terminalId: dataTask.orcaTerminalId,
      tool: 'bash',
      input: { command: 'DROP TABLE orders;' }
    });
    assert.ok(deny?.deny);
    assert.equal(engine.getSnapshot().counts.guardrailBlocks, 1);

    // Complete -> L2 awaiting_reply_approval -> approveReply -> exact open-dingtalk-id
    await engine.handleAgentStatusChanged({
      workspaceId: dataTask.orcaWorkspaceId ?? null,
      paneKey: 'pane1',
      terminalId: dataTask.orcaTerminalId,
      state: 'done',
      receivedAt: Date.now()
    });
    assert.equal(engine.getSnapshot().tasks[0].status, 'awaiting_reply_approval');

    await engine.approveReply(dataTask.id, '已核查：昨天订单总数正常。');
    assert.equal(sentReplies.length, 1);
    assert.ok(sentReplies[0].includes('--open-dingtalk-id'));
    assert.ok(sentReplies[0].includes('od_wang'));
    assert.equal(engine.getSnapshot().tasks[0].status, 'completed');

    await engine.shutdown();
  });

  it('auto-replies on L1_AUTO once and falls back to review during cooldown', async () => {
    const { engine, sentReplies } = createHarness();
    await engine.init({ triageMode: 'heuristic' });
    await engine.updateConfig({
      replyCooldownSec: 120,
      dailyAutoReplyLimit: 5,
      routes: {
        ...engine.getSnapshot().config.routes,
        'data-check': {
          ...engine.getSnapshot().config.routes['data-check'],
          defaultRisk: 'L1_AUTO'
        }
      }
    });

    for (const id of ['ev-a', 'ev-b']) {
      engine.handleIncomingEvent(
        {
          eventId: id,
          scope: 'group',
          conversationId: 'cid_same',
          senderName: '张三',
          senderOpenDingtalkId: 'od_z',
          messageId: id,
          content: `帮我核查 ${id} 报表数据`,
          timestamp: Date.now()
        },
        { immediate: true }
      );
      await new Promise(r => setTimeout(r, 25));
      const t = engine.getSnapshot().tasks.find(x => x.sourceText.includes(id))!;
      await engine.handleAgentStatusChanged({
        workspaceId: t.orcaWorkspaceId ?? null,
        paneKey: 'p',
        terminalId: t.orcaTerminalId,
        state: 'done',
        receivedAt: Date.now()
      });
    }

    assert.equal(sentReplies.length, 1, 'second reply in cooldown window must downgrade to review');
    const statuses = engine.getSnapshot().tasks.map(t => t.status);
    assert.ok(statuses.includes('completed'));
    assert.ok(statuses.includes('awaiting_reply_approval'));

    await engine.shutdown();
  });

  it('downloads screenshot automatically, triages with Orca subscription, and injects path into worktree prompt', async () => {
    const mediaRoot = mkdtempSync(join(tmpdir(), 'oneinone-e2e-media-'));
    try {
      const mediaDownloader = new DwsMediaDownloader({
        mediaRootDir: mediaRoot,
        execFileFn: async (_cmd, args, _timeout, cwd) => {
          const outIdx = args.indexOf('--output');
          const relOut = args[outIdx + 1];
          writeFileSync(resolve(cwd!, relOut), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
          return { stdout: JSON.stringify({ savedPath: relOut }), stderr: '' };
        }
      });

      const triageRunner = new OrcaAgentTriageRunner(async (_cmd, args) => {
        if (args[0] === 'agent' && args[1] === 'launch') {
          assert.ok(args.some(a => a.includes('bug_shot.png')), 'triage prompt must include downloaded screenshot path');
          return { stdout: JSON.stringify({ sessionId: 'sess_1', requestId: 'req_1' }), stderr: '' };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          return { stdout: JSON.stringify({ state: 'done' }), stderr: '' };
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            stdout: JSON.stringify({
              state: 'done',
              messages: [
                {
                  role: 'assistant',
                  content: JSON.stringify({
                    action: 'dispatch',
                    reason: '截图明确展示登录 500 报错',
                    tasks: [
                      {
                        kind: 'bug-fix',
                        title: '修复截图中的登录报错',
                        summary: '根据截图堆栈修复 order-api',
                        projectHint: 'order-api',
                        riskLevel: 'L2_CONFIRM_REPLY'
                      }
                    ]
                  })
                }
              ]
            }),
            stderr: ''
          };
        }
        throw new Error(`unexpected orca call: ${args.join(' ')}`);
      });

      const { engine, launched } = createHarness({
        mediaDownloader,
        triageEngine: new TriageEngine({ orcaTriageRunner: triageRunner })
      });
      await engine.init();

      engine.handleIncomingEvent(
        {
          eventId: 'ev-shot',
          scope: 'group',
          conversationId: 'cid_bug',
          senderName: '测试小周',
          senderOpenDingtalkId: 'od_zhou',
          messageId: 'm_shot',
          content: '[图片]',
          hasImage: true,
          imageRefs: [
            {
              resourceType: 'mediaId',
              resourceId: 'med_bug_1',
              messageId: 'm_shot',
              conversationId: 'cid_bug',
              source: 'direct',
              fileName: 'bug_shot.png'
            }
          ],
          timestamp: Date.now()
        },
        { immediate: true }
      );
      await new Promise(r => setTimeout(r, 80));

      const task = engine.getSnapshot().tasks.find(t => t.kind === 'bug-fix');
      assert.ok(task, 'image-only message must not be filtered and must dispatch bug-fix');
      assert.equal(task.triageEngine, 'orca-agent');
      assert.equal(task.imagePaths.length, 1);
      assert.ok(task.imagePaths[0].endsWith('bug_shot.png'));

      const wsCreate = launched.find(c => c.method === 'workspace.create');
      assert.ok(wsCreate, 'bug-fix must spawn git worktree via workspace.create');
      assert.ok(String(wsCreate.params.prompt || '').includes(task.imagePaths[0]), 'dispatched worktree prompt must include screenshot path');

      await engine.shutdown();
    } finally {
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });

  it('keeps simulated messages isolated from real Orca dispatch and DingTalk send', async () => {
    const { engine, sentReplies, launched } = createHarness();
    await engine.init();
    const dispatchCalls = () => launched.filter(c => c.method === 'workspace.create' || c.method === 'agent.launch').length;
    const beforeCalls = dispatchCalls();
    const created = await engine.simulateIncomingMessage({
      scope: 'group',
      senderName: '模拟人',
      text: 'order-api 登录报错 500 需要修复'
    });
    assert.equal(created.length, 1);
    assert.equal(created[0].simulated, true);
    assert.equal(created[0].status, 'awaiting_reply_approval');
    assert.equal(dispatchCalls(), beforeCalls, 'simulate must not call workspace.create/agent.launch');

    await engine.approveReply(created[0].id);
    assert.equal(sentReplies.length, 0, 'simulate must not invoke real dws send');
    await engine.shutdown();
  });
});
