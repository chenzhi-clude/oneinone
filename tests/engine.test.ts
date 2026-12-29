import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DingTalkImEvent, OrcaWorkerApi } from '../src/types.ts';
import { MemoryStorageBackend } from '../src/core/store.ts';
import { OneInOneEngine } from '../src/core/engine.ts';
import { DwsClient } from '../src/dws/client.ts';
import { DwsMediaDownloader } from '../src/dws/media.ts';
import activate, { deactivate } from '../src/worker.ts';

function createMockOrca(opts?: { hostCall?: (method: string, params?: unknown) => Promise<unknown> }) {
  const hostCalls: Array<{ method: string; params: unknown }> = [];
  const posted: Array<{ event: string; payload: unknown }> = [];
  const commands = new Map<string, (args: unknown) => unknown>();
  const panelHandlers = new Map<string, (input: unknown) => unknown>();

  const orca: OrcaWorkerApi = {
    api: { major: 1, minor: 10 },
    commands: {
      register(id, fn) {
        commands.set(id, fn);
        return { dispose: () => { commands.delete(id); } };
      }
    },
    host: {
      has: () => true,
      async call(method, params) {
        hostCalls.push({ method, params });
        if (opts?.hostCall) return await opts.hostCall(method, params);
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: 'ws_bot_1',
                kind: 'folder',
                name: 'dingtalk-bot',
                path: '/home/user/.orca/bots/dingtalk-bot',
                branch: null,
                hostId: 'local'
              }
            ]
          };
        }
        return { ok: true };
      }
    },
    panels: {
      handle(name, fn) {
        panelHandlers.set(name, fn);
        return { dispose: () => { panelHandlers.delete(name); } };
      },
      post(event, payload) {
        posted.push({ event, payload });
      }
    },
    log() {}
  };

  return { orca, hostCalls, posted, commands, panelHandlers };
}

describe('OneInOneEngine Bot Bridge integration', () => {
  it('binds Bot, downloads screenshot, delivers to Bot, creates confirm draft, and sends reply via dws', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oneinone-e2e-'));
    const botsDir = join(tempRoot, 'bots');
    const mediaRoot = join(tempRoot, 'media');
    mkdirSync(join(botsDir, 'dingtalk-bot'), { recursive: true });
    writeFileSync(
      join(botsDir, 'dingtalk-bot', 'bot.json'),
      JSON.stringify({ id: 'bot_1', name: '钉钉总管', agent: 'claude' }),
      'utf8'
    );

    const mock = createMockOrca();
    const dwsSent: string[][] = [];
    const botSendCalls: Array<{ args: string[]; body: string }> = [];
    let botTools: Array<{ name: string; detail: string }> = [];

    const execFileFn = async (cmd: string, args: string[], _timeout: number, cwd?: string) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { stdout: JSON.stringify({ result: [] }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === '--bot') {
        return { stdout: JSON.stringify({ result: { own: botTools } }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'add') {
        botTools = [{ name: 'dingtalk', detail: args[3] }];
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'rm') {
        botTools = [];
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        const bf = args[args.indexOf('--body-file') + 1];
        botSendCalls.push({ args, body: readFileSync(bf, 'utf8') });
        return { stdout: JSON.stringify({ ok: true, result: { message: { id: 'msg_handoff_1' } } }), stderr: '' };
      }
      if (cmd.includes('dws') || args[0] === 'chat') {
        if (args.includes('+messages-resource-download')) {
          const outIdx = args.indexOf('--output');
          const relOut = args[outIdx + 1];
          const absOut = join(cwd || mediaRoot, relOut);
          writeFileSync(absOut, 'png-bytes');
          return { stdout: JSON.stringify({ savedPath: relOut }), stderr: '' };
        }
        if (args.includes('+messages-send')) {
          dwsSent.push(args);
          return { stdout: JSON.stringify({ ok: true }), stderr: '' };
        }
      }
      if (args.includes('profile') && args.includes('list')) {
        return { stdout: JSON.stringify({ profiles: [{ id: 'p1', name: '公司账号', default: true }] }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    };

    const engine = new OneInOneEngine({
      orca: mock.orca,
      storage: new MemoryStorageBackend(),
      dwsClient: new DwsClient(execFileFn),
      mediaDownloader: new DwsMediaDownloader({ execFileFn, mediaRootDir: mediaRoot }),
      execFileFn,
      botsDir
    });

    try {
      await engine.init({ mcpPort: 0, dwsPath: 'dws', replyMode: 'confirm' });
      const snapAfterBind = await engine.bindBot('钉钉总管');
      assert.equal(snapAfterBind.config.targetBot, '钉钉总管');
      assert.equal(botTools.length, 1);
      assert.equal(botTools[0].name, 'dingtalk');
      assert.match(botTools[0].detail, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//);

      const ev: DingTalkImEvent = {
        eventId: 'ev_shot_1',
        scope: 'group',
        conversationId: 'cid_orders',
        senderName: '李四',
        senderOpenDingtalkId: 'u_lisi',
        messageId: 'm_shot_1',
        content: '支付页报错，见截图',
        timestamp: Date.now(),
        hasImage: true,
        imageRefs: [
          {
            resourceType: 'mediaId',
            resourceId: 'media_123',
            messageId: 'm_shot_1',
            conversationId: 'cid_orders',
            source: 'direct',
            fileName: 'bug_shot.png'
          }
        ]
      };

      await engine.handleBatch({
        batchId: 'b_shot_1',
        scope: 'group',
        conversationId: 'cid_orders',
        senderName: '李四',
        senderOpenDingtalkId: 'u_lisi',
        anchorMessageId: 'm_shot_1',
        messages: [ev],
        combinedText: '[李四] 支付页报错，见截图',
        contextMessages: [],
        images: [],
        imageErrors: [],
        startedAt: Date.now(),
        flushedAt: Date.now()
      });

      assert.equal(botSendCalls.length, 1);
      const fileIdx = botSendCalls[0].args.indexOf('--file');
      assert.ok(fileIdx >= 0, 'should attach screenshot via --file');
      assert.match(botSendCalls[0].args[fileIdx + 1], /bug_shot\.png$/);

      const requestId = engine.getSnapshot().deliveries[0].id;
      const mcpRes = await engine.handleMcpReply({
        request_id: requestId,
        markdown: '已定位并修复支付页空指针问题。'
      });
      assert.equal(mcpRes.ok, true);
      assert.equal(mcpRes.status, 'pending_approval');
      assert.equal(mock.hostCalls.some(c => c.method === 'notifications.show'), true);
      assert.equal(dwsSent.length, 0);

      await engine.approveReplyDraft(mcpRes.draft_id!);
      assert.equal(dwsSent.length, 1);
      assert.equal(dwsSent[0][dwsSent[0].indexOf('--group') + 1], 'cid_orders');
      const finalSnap = engine.getSnapshot();
      assert.equal(finalSnap.deliveries[0].status, 'replied');
      const assertNoUndefined = (val: unknown, path: string): void => {
        if (val === null || typeof val !== 'object') return;
        if (Array.isArray(val)) {
          val.forEach((item, idx) => {
            assert.notEqual(item, undefined, `${path}[${idx}] must not be undefined`);
            assertNoUndefined(item, `${path}[${idx}]`);
          });
          return;
        }
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          assert.notEqual(v, undefined, `${path}.${k} must not be undefined`);
          assertNoUndefined(v, `${path}.${k}`);
        }
      };
      assertNoUndefined(finalSnap, 'snapshot');
    } finally {
      await engine.shutdown();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('sends reply immediately via dws with --yes -f json on real DM when replyMode is auto, and isolates simulated drafts', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oneinone-auto-'));
    const botsDir = join(tempRoot, 'bots');
    mkdirSync(botsDir, { recursive: true });
    const mock = createMockOrca();
    const dwsSent: string[][] = [];

    const execFileFn = async (_cmd: string, args: string[]) => {
      if (args.includes('+messages-send')) {
        dwsSent.push(args);
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === '--bot') {
        return { stdout: JSON.stringify({ result: { own: [] } }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    };

    const engine = new OneInOneEngine({
      orca: mock.orca,
      storage: new MemoryStorageBackend(),
      dwsClient: new DwsClient(execFileFn),
      execFileFn,
      botsDir
    });

    try {
      await engine.init({ mcpPort: 0, dwsPath: 'dws', targetBot: '钉钉总管', replyMode: 'auto' });
      const realOpenId = 'DAAAAAAAAAAAiE';
      const delivery = await engine.handleBatch({
        batchId: 'b_real_dm',
        scope: 'direct',
        conversationId: 'cid_dm_real',
        senderName: '王五',
        senderOpenDingtalkId: realOpenId,
        anchorMessageId: 'm_dm_1',
        messages: [
          {
            eventId: 'ev_dm_1',
            scope: 'direct',
            conversationId: 'cid_dm_real',
            senderName: '王五',
            senderOpenDingtalkId: realOpenId,
            messageId: 'm_dm_1',
            content: '帮我看下状态',
            timestamp: Date.now()
          }
        ],
        combinedText: '[王五] 帮我看下状态',
        contextMessages: [],
        images: [],
        imageErrors: [],
        startedAt: Date.now(),
        flushedAt: Date.now()
      });
      assert.ok(delivery);

      const res = await engine.handleMcpReply({
        request_id: delivery.id,
        markdown: '当前一切正常。'
      });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'sent');
      assert.equal(dwsSent.length, 1);
      assert.equal(dwsSent[0][dwsSent[0].indexOf('--open-dingtalk-id') + 1], realOpenId);
      assert.equal(dwsSent[0].includes('--yes'), true);
      assert.equal(dwsSent[0][dwsSent[0].indexOf('-f') + 1], 'json');
      assert.equal(engine.getSnapshot().drafts.length, 0);
      assert.equal(engine.getSnapshot().deliveries[0].status, 'replied');

      // Direct reply without request_id routes cid_ to --group and plain userId to --user
      const byCid = await engine.handleMcpReply({
        scope: 'direct',
        target_id: 'cid_dm_direct_fallback',
        markdown: '通过会话ID回复'
      });
      assert.equal(byCid.ok, true);
      assert.equal(dwsSent[1][dwsSent[1].indexOf('--group') + 1], 'cid_dm_direct_fallback');

      const byUser = await engine.handleMcpReply({
        scope: 'direct',
        target_id: 'staff_direct_01',
        markdown: '通过userId回复'
      });
      assert.equal(byUser.ok, true);
      assert.equal(dwsSent[2][dwsSent[2].indexOf('--user') + 1], 'staff_direct_01');

      // Simulated test message in confirm mode must NOT call real dws
      await engine.updateConfig({ replyMode: 'confirm' });
      const simDelivery = await engine.simulateToBot({ scope: 'group', senderName: '测试同事', text: '测试' });
      assert.ok(simDelivery);
      const simReply = await engine.handleMcpReply({ request_id: simDelivery.id, markdown: '已收到' });
      assert.equal(simReply.status, 'pending_approval');
      const approved = await engine.approveReplyDraft(simReply.draft_id!);
      assert.equal(approved.status, 'sent');
      assert.equal(dwsSent.length, 3, 'simulated draft approval must not call real dws');
    } finally {
      await engine.shutdown();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('filters self-sent direct messages matching dws contact user me identity', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'oneinone-self-'));
    const botsDir = join(tempRoot, 'bots');
    mkdirSync(botsDir, { recursive: true });
    const fakeDws = join(tempRoot, 'dws');
    writeFileSync(fakeDws, '#!/bin/sh\n');
    chmodSync(fakeDws, 0o755);
    const mock = createMockOrca();
    const botSendCalls: string[][] = [];

    const execFileFn = async (_cmd: string, args: string[]) => {
      if (args.includes('contact') && args.includes('me')) {
        return {
          stdout: JSON.stringify({
            result: {
              userId: 'staff_me_01',
              openDingTalkId: 'DselfOpenId123456',
              name: '我自己'
            }
          }),
          stderr: ''
        };
      }
      if (args.includes('profile') && args.includes('list')) {
        return { stdout: JSON.stringify({ profiles: [] }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === '--bot') {
        return { stdout: JSON.stringify({ result: { own: [] } }), stderr: '' };
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        botSendCalls.push(args);
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    };

    const engine = new OneInOneEngine({
      orca: mock.orca,
      storage: new MemoryStorageBackend(),
      dwsClient: new DwsClient(execFileFn),
      execFileFn,
      botsDir
    });

    try {
      await engine.init({ mcpPort: 0, dwsPath: fakeDws, targetBot: '钉钉总管', debounceSec: 2 });
      const env = await engine.refreshEnvironment();
      assert.equal(env.selfIdentity?.userId, 'staff_me_01');
      assert.equal(env.selfIdentity?.openDingTalkId, 'DselfOpenId123456');

      // Self-sent DM matched by openDingTalkId
      const byOpenId = engine.handleIncomingEvent(
        {
          eventId: 'ev_self_1',
          scope: 'direct',
          conversationId: 'cid_dm_colleague',
          senderName: '我自己',
          senderOpenDingtalkId: 'DselfOpenId123456',
          messageId: 'm_self_1',
          content: '我私发给同事的消息',
          timestamp: Date.now()
        },
        { immediate: true }
      );
      assert.equal(byOpenId, false);

      // Self-sent DM matched by userId
      const byUserId = engine.handleIncomingEvent(
        {
          eventId: 'ev_self_2',
          scope: 'direct',
          conversationId: 'cid_dm_colleague',
          senderName: '我自己',
          senderOpenDingtalkId: '',
          senderUserId: 'staff_me_01',
          messageId: 'm_self_2',
          content: '另一条我发的私聊消息',
          timestamp: Date.now()
        },
        { immediate: true }
      );
      assert.equal(byUserId, false);
      assert.equal(botSendCalls.length, 0);
      assert.equal(engine.getSnapshot().deliveries.length, 0);
    } finally {
      await engine.shutdown();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('survives consent_required errors during activate and makes zero host calls in deactivate', async () => {
    const mock = createMockOrca({
      async hostCall() {
        const err = new Error('plugin is not enabled with current consent') as Error & { code?: string };
        err.code = 'consent_required';
        throw err;
      }
    });

    // Should NOT throw during activate even when every host call fails with consent_required
    await activate(mock.orca);

    // Handlers must be registered synchronously and callable
    assert.equal(mock.panelHandlers.has('state.get'), true);
    assert.equal(mock.commands.has('oneinone.toggleListener'), true);
    const snap = (await mock.panelHandlers.get('state.get')!({})) as { config: { replyMode: string } };
    assert.equal(snap.config.replyMode, 'confirm');

    // Record host call count before deactivate, then ensure deactivate adds ZERO host calls
    const callsBeforeDeactivate = mock.hostCalls.length;
    await deactivate();
    assert.equal(mock.hostCalls.length, callsBeforeDeactivate);
  });
});
