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
import type { DingTalkImEvent, OrcaWorkerApi } from '../src/types.ts';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Simulation failed: ${msg}`);
}

const mediaRoot = mkdtempSync(join(tmpdir(), 'oneinone-sim-media-'));

try {
  const hostCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sentDwsArgs: string[][] = [];
  const notifications: string[] = [];

  const mockOrca: OrcaWorkerApi = {
    api: { major: 1, minor: 9 },
    host: {
      has(method: string) {
        return [
          'project.list',
          'workspace.list',
          'workspace.create',
          'agent.launch',
          'terminal.read',
          'notifications.show',
          'statusBar.update',
          'storage.get',
          'storage.set',
          'storage.delete'
        ].includes(method);
      },
      async call(method: string, params: Record<string, unknown> = {}) {
        hostCalls.push({ method, params });
        if (method === 'project.list') {
          return {
            projects: [
              { id: 'proj-order', name: 'order-api', kind: 'git', hostId: 'local', path: '/repos/order-api' },
              { id: 'proj-crm', name: 'crm-web', kind: 'git', hostId: 'local', path: '/repos/crm-web' }
            ]
          };
        }
        if (method === 'workspace.list') {
          return {
            workspaces: [
              { id: 'ws-ops', kind: 'folder', name: 'ops-desk', path: '/repos/ops-desk', branch: null, hostId: 'local' }
            ]
          };
        }
        if (method === 'workspace.create') {
          return { workspaceId: `wt_${String(params.name)}`, terminalId: `term_${String(params.name)}` };
        }
        if (method === 'agent.launch') {
          return { terminalId: `term_launch_${hostCalls.length}` };
        }
        if (method === 'terminal.read') {
          const tid = String(params.terminalId || '');
          return {
            lines: [
              `[${tid}] task finished`,
              '=== REPLY_DRAFT ===',
              tid.includes('fix')
                ? 'order-api 登录 500 超时已在隔离分支修复并通过回归测试，请确认是否合并发布。'
                : '昨日订单支付对账完成：支付宝渠道差异 0 笔，微信渠道待结算 2 笔（合计 128 元）。',
              '=== END_REPLY_DRAFT ==='
            ]
          };
        }
        if (method === 'notifications.show') {
          notifications.push(String(params.title || ''));
          return { delivered: true };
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

  const mockDwsClient = new DwsClient(async (_cmd, args) => {
    if (args[0] === 'profile') {
      return { stdout: JSON.stringify([{ id: 'corp_default', name: '主企业账号', is_default: true }]), stderr: '' };
    }
    if (args.includes('+chat-messages')) {
      return { stdout: JSON.stringify([{ senderName: '产品小李', content: '昨天晚高峰开始有用户反馈登录超时', create_time: Date.now() - 60_000 }]), stderr: '' };
    }
    if (args.includes('+messages-send')) {
      sentDwsArgs.push(args);
      return { stdout: '{"ok":true}', stderr: '' };
    }
    return { stdout: '{}', stderr: '' };
  });

  const mockMediaDownloader = new DwsMediaDownloader({
    mediaRootDir: mediaRoot,
    execFileFn: async (_cmd, args, _timeout, cwd) => {
      const outIdx = args.indexOf('--output');
      const relOut = args[outIdx + 1];
      writeFileSync(resolve(cwd!, relOut), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
      return { stdout: JSON.stringify({ savedPath: relOut }), stderr: '' };
    }
  });

  let orcaTriageCalls = 0;
  let lastTriagePrompt = '';
  const mockTriageRunner = new OrcaAgentTriageRunner(async (_cmd, args) => {
    if (args[0] === 'agent' && (args[1] === 'launch' || args[1] === 'send')) {
      orcaTriageCalls += 1;
      const pIdx = args.indexOf('--prompt');
      lastTriagePrompt = pIdx >= 0 ? args[pIdx + 1] : args[3];
      return {
        stdout: JSON.stringify({ sessionId: 'sess_orca_triage', requestId: `req_${orcaTriageCalls}`, outcome: { kind: 'chat' } }),
        stderr: ''
      };
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return { stdout: JSON.stringify({ state: 'done', outcome: 'success' }), stderr: '' };
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      if (lastTriagePrompt.includes('中午吃什么')) {
        return { stdout: JSON.stringify({ state: 'done', messages: [{ role: 'assistant', content: '{"action":"ignore","reason":"日常闲聊","tasks":[]}' }] }), stderr: '' };
      }
      if (lastTriagePrompt.includes('bug_screenshot.png')) {
        return {
          stdout: JSON.stringify({
            state: 'done',
            messages: [
              {
                role: 'assistant',
                content: JSON.stringify({
                  action: 'dispatch',
                  reason: '识别出数据核查与带截图的 Bug 修复',
                  tasks: [
                    { kind: 'data-check', title: '核查昨天订单支付差异', summary: '只读核查昨天支付宝/微信订单差异', projectHint: '', riskLevel: 'L2_CONFIRM_REPLY' },
                    { kind: 'bug-fix', title: '修复 order-api 登录 500 超时', summary: '结合截图定位登录 500 超时根因并修复', projectHint: 'order-api', riskLevel: 'L2_CONFIRM_REPLY' }
                  ]
                })
              }
            ]
          }),
          stderr: ''
        };
      }
      if (lastTriagePrompt.includes('重启订单中心缓存')) {
        return {
          stdout: JSON.stringify({
            state: 'done',
            messages: [
              {
                role: 'assistant',
                content: JSON.stringify({
                  action: 'dispatch',
                  reason: '运维变更需要审批',
                  tasks: [
                    { kind: 'ops-action', title: '重启订单中心缓存服务', summary: '滚动重启 redis 缓存', projectHint: 'order-api', riskLevel: 'L3_CONFIRM_EXEC', executionPlan: '先检查主从同步，再滚动重启' }
                  ]
                })
              }
            ]
          }),
          stderr: ''
        };
      }
      return {
        stdout: JSON.stringify({
          state: 'done',
          messages: [
            {
              role: 'assistant',
              content: JSON.stringify({
                action: 'dispatch',
                reason: '新功能开发需求',
                tasks: [
                  { kind: 'dev-feature', title: 'crm-web 新增导出 CSV 功能', summary: '新增报表 CSV 导出按钮与接口', projectHint: 'crm-web', riskLevel: 'L2_CONFIRM_REPLY' }
                ]
              })
            }
          ]
        }),
        stderr: ''
      };
    }
    throw new Error(`Unexpected mock orca args: ${args.join(' ')}`);
  });

  const mockDispatcher = new OrcaDispatcher(mockOrca, mockDwsClient, async (_cmd, args) => {
    if (args[0] === 'agent' && args[1] === 'installed') {
      return { stdout: JSON.stringify([{ id: 'claude', name: 'Claude Code', default: true }, { id: 'codex', name: 'Codex' }]), stderr: '' };
    }
    if (args[0] === 'bot' && args[1] === 'list') {
      return { stdout: JSON.stringify([{ name: 'OpsBot', model: 'claude-sonnet-4.5' }]), stderr: '' };
    }
    return { stdout: '[]', stderr: '' };
  });

  const engine = new OneInOneEngine({
    orca: mockOrca,
    storage: new MemoryStorageBackend(),
    getTriageApiKey: async () => null,
    setTriageApiKey: async () => {},
    dwsClient: mockDwsClient,
    mediaDownloader: mockMediaDownloader,
    triageEngine: new TriageEngine({ orcaTriageRunner: mockTriageRunner }),
    dispatcher: mockDispatcher
  });

  await engine.init({ debounceSec: 2, maxWaitSec: 5, triageMode: 'orca-agent' });

  const mkEvent = (id: string, conv: string, sender: string, text: string): DingTalkImEvent => ({
    eventId: id,
    scope: 'group',
    conversationId: conv,
    senderName: sender,
    senderOpenDingtalkId: `open_${sender}`,
    messageId: `msg_${id}`,
    content: text,
    timestamp: Date.now()
  });

  // 1. Noise message filtered
  const noiseAccepted = engine.handleIncomingEvent(mkEvent('e1', 'cid_ops', '小王', '收到好的'));
  assert(noiseAccepted === false, 'low-signal noise must be filtered');

  // 2. Casual chat ignored by Orca-agent triage (zero API key!)
  engine.handleIncomingEvent(mkEvent('e2', 'cid_chat', '小张', '大家中午吃什么呀'), { immediate: true });
  await new Promise(r => setTimeout(r, 40));

  // 3. Multi-clause real work message WITH screenshot attachment
  const workEv: DingTalkImEvent = {
    ...mkEvent('e3', 'cid_work', '财务王姐', '紧急：帮忙核查一下昨天订单支付差异，另外 order-api 登录接口报 500 超时需要修复一下'),
    hasImage: true,
    imageRefs: [
      {
        resourceType: 'mediaId',
        resourceId: 'med_bug_shot',
        messageId: 'msg_e3',
        conversationId: 'cid_work',
        source: 'direct',
        fileName: 'bug_screenshot.png'
      }
    ]
  };
  engine.handleIncomingEvent(workEv, { immediate: true });
  await new Promise(r => setTimeout(r, 40));

  // 4. High-risk ops-action
  engine.handleIncomingEvent(mkEvent('e4', 'cid_ops', '运维老刘', '请执行重启订单中心缓存服务'), { immediate: true });
  await new Promise(r => setTimeout(r, 40));

  // 5. Dev feature request
  engine.handleIncomingEvent(mkEvent('e5', 'cid_dev', '产品小李', '需求：给 crm-web 开发一个新的导出 CSV 功能'), { immediate: true });
  await new Promise(r => setTimeout(r, 60));

  const afterDispatch = engine.getSnapshot();
  console.log('1) Tasks created (orca-agent triage, 0 API Key):', afterDispatch.tasks.map(t => `${t.kind}:${t.triageEngine}:${t.status}:imgs=${t.imagePaths.length}`).join(' | '));
  assert(afterDispatch.tasks.every(t => t.triageEngine === 'orca-agent'), 'all tasks should be triaged via orca-agent subscription');
  assert(afterDispatch.tasks.some(t => t.kind === 'bug-fix' && t.imagePaths.length === 1 && t.orcaWorkspaceId?.startsWith('wt_')), 'bug-fix should include screenshot and spawn git worktree');

  const bugCreateCall = hostCalls.find(c => c.method === 'workspace.create' && String(c.params.name).includes('fix'));
  assert(bugCreateCall && String(bugCreateCall.params.prompt).includes('bug_screenshot.png'), 'bug-fix worktree prompt must include local screenshot path');
  console.log('2) Screenshot passed into bug-fix worktree prompt: bug_screenshot.png');

  // Verify agent.tool.before guardrail blocks DELETE SQL on data-check terminal synchronously
  const dataTask = afterDispatch.tasks.find(t => t.kind === 'data-check')!;
  const denied = engine.handleToolBeforeHook({
    agent: 'claude',
    workspaceId: dataTask.orcaWorkspaceId ?? null,
    terminalId: dataTask.orcaTerminalId,
    tool: 'bash',
    input: { command: 'psql -c "DELETE FROM orders WHERE id = 1;"' }
  });
  assert(denied?.deny, 'data-check must deny DELETE SQL');
  console.log('3) Guardrail blocked:', denied.deny);

  // Complete data-check task -> L2 awaiting_reply_approval -> approve reply -> dws +messages-send
  await engine.handleAgentStatusChanged({
    workspaceId: dataTask.orcaWorkspaceId ?? null,
    paneKey: 'p1',
    terminalId: dataTask.orcaTerminalId,
    state: 'done',
    receivedAt: Date.now()
  });
  const readyDataTask = engine.getSnapshot().tasks.find(t => t.id === dataTask.id)!;
  assert(readyDataTask.status === 'awaiting_reply_approval', 'L2 task should await reply approval');
  await engine.approveReply(readyDataTask.id);
  assert(sentDwsArgs.length === 1 && sentDwsArgs[0].includes('cid_work'), 'reply must target exact conversation_id cid_work');
  console.log('4) Reply emitted via dws:', sentDwsArgs[0].join(' '));

  // Approve L3 ops-action execution
  const opsTask = engine.getSnapshot().tasks.find(t => t.kind === 'ops-action')!;
  await engine.approveExecution(opsTask.id);
  assert(engine.getSnapshot().tasks.find(t => t.id === opsTask.id)?.execApproved, 'ops-action should dispatch after approval');

  await engine.shutdown();
  console.log(`SIMULATION_OK (orcaTriageCalls=${orcaTriageCalls}, tasks=${engine.getSnapshot().counts.total}, dwsReplies=${sentDwsArgs.length}, notifications=${notifications.length})`);
} finally {
  rmSync(mediaRoot, { recursive: true, force: true });
}
