import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DingTalkImEvent, OrcaWorkerApi } from '../src/types.ts';
import { MemoryStorageBackend } from '../src/core/store.ts';
import { OneInOneEngine } from '../src/core/engine.ts';
import { DwsClient } from '../src/dws/client.ts';
import { DwsMediaDownloader } from '../src/dws/media.ts';

async function main(): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), 'oneinone-sim-'));
  const botsDir = join(tempRoot, 'bots');
  const mediaRoot = join(tempRoot, 'media');
  mkdirSync(join(botsDir, 'dingtalk-master'), { recursive: true });
  writeFileSync(
    join(botsDir, 'dingtalk-master', 'bot.json'),
    JSON.stringify({ id: 'bot_sim', name: '钉钉总管', agent: 'claude' }),
    'utf8'
  );
  writeFileSync(join(botsDir, 'dingtalk-master', 'SOUL.md'), '# 钉钉总管\n\n负责钉钉消息分诊、转派与回复。', 'utf8');

  const notifications: string[] = [];
  const dwsReplies: string[][] = [];
  const botDispatches: Array<{ args: string[]; body: string }> = [];
  let botTools: Array<{ name: string; detail: string }> = [];

  const mockOrca: OrcaWorkerApi = {
    api: { major: 1, minor: 10 },
    commands: { register: () => ({ dispose() {} }) },
    host: {
      has: () => true,
      async call(method, params) {
        if (method === 'notifications.show') {
          const p = params as { title: string; body?: string };
          notifications.push(`${p.title}: ${p.body ?? ''}`);
        }
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: 'ws_sim_bot',
                kind: 'folder',
                name: 'dingtalk-master',
                path: join(botsDir, 'dingtalk-master'),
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
      handle: () => ({ dispose() {} }),
      post() {}
    },
    log() {}
  };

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
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const bf = args[args.indexOf('--body-file') + 1];
      botDispatches.push({ args, body: readFileSync(bf, 'utf8') });
      return { stdout: JSON.stringify({ ok: true, result: { message: { id: 'sim_msg_1' } } }), stderr: '' };
    }
    if (args.includes('+messages-resource-download')) {
      const relOut = args[args.indexOf('--output') + 1];
      writeFileSync(join(cwd || mediaRoot, relOut), 'fake-screenshot-png');
      return { stdout: JSON.stringify({ savedPath: relOut }), stderr: '' };
    }
    if (args.includes('+messages-send')) {
      dwsReplies.push(args);
      return { stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (args.includes('profile') && args.includes('list')) {
      return { stdout: JSON.stringify({ profiles: [{ id: 'corp_demo', name: '演示企业', default: true }] }), stderr: '' };
    }
    return { stdout: '{}', stderr: '' };
  };

  const engine = new OneInOneEngine({
    orca: mockOrca,
    storage: new MemoryStorageBackend(),
    dwsClient: new DwsClient(execFileFn),
    mediaDownloader: new DwsMediaDownloader({ execFileFn, mediaRootDir: mediaRoot }),
    execFileFn,
    botsDir
  });

  try {
    await engine.init({ mcpPort: 0, dwsPath: 'dws', replyMode: 'confirm' });
    const snap = await engine.bindBot('钉钉总管');
    const mcpUrl = snap.env.mcpUrl;
    assert.ok(mcpUrl.startsWith('http://127.0.0.1:'), 'MCP server should listen on loopback');
    console.log(`1) Bound Orca Bot "钉钉总管" with dingtalk MCP: ${mcpUrl.replace(/\/mcp\/.+$/, '/mcp/[TOKEN]')}`);

    const ev: DingTalkImEvent = {
      eventId: 'sim_ev_1',
      scope: 'group',
      conversationId: 'cid_work',
      senderName: '张三',
      senderOpenDingtalkId: 'u_zhangsan',
      messageId: 'm_sim_1',
      content: '订单支付页报错，见截图',
      timestamp: Date.now(),
      hasImage: true,
      imageRefs: [
        {
          resourceType: 'mediaId',
          resourceId: 'media_sim_shot',
          messageId: 'm_sim_1',
          conversationId: 'cid_work',
          source: 'direct',
          fileName: 'bug_screenshot.png'
        }
      ]
    };

    const record = await engine.handleBatch({
      batchId: 'sim_batch_1',
      scope: 'group',
      conversationId: 'cid_work',
      senderName: '张三',
      senderOpenDingtalkId: 'u_zhangsan',
      anchorMessageId: 'm_sim_1',
      messages: [ev],
      combinedText: '[张三] 订单支付页报错，见截图',
      contextMessages: [],
      images: [],
      imageErrors: [],
      startedAt: Date.now(),
      flushedAt: Date.now()
    });
    assert.ok(record);
    assert.equal(botDispatches.length, 1);
    const attachedFile = botDispatches[0].args[botDispatches[0].args.indexOf('--file') + 1];
    assert.match(attachedFile, /bug_screenshot\.png$/);
    console.log(`2) Delivered to bot:钉钉总管 with screenshot: bug_screenshot.png`);

    // Simulate the Orca Bot invoking real loopback HTTP MCP `dingtalk_reply`
    const mcpHttpRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dingtalk_reply',
          arguments: {
            request_id: record.id,
            markdown: '已复现并修复支付页空指针问题，PR 已创建待审查。'
          }
        }
      })
    });
    assert.equal(mcpHttpRes.status, 200);
    const mcpJson = (await mcpHttpRes.json()) as { result: { content: Array<{ text: string }> } };
    const replyResult = JSON.parse(mcpJson.result.content[0].text) as { ok: boolean; status: string; draft_id: string };
    assert.equal(replyResult.ok, true);
    assert.equal(replyResult.status, 'pending_approval');
    console.log(`3) Bot called MCP dingtalk_reply -> confirm draft created (${replyResult.draft_id})`);

    await engine.approveReplyDraft(replyResult.draft_id);
    assert.equal(dwsReplies.length, 1);
    console.log(`4) Reply emitted via dws: ${dwsReplies[0].join(' ')}`);

    console.log(
      `SIMULATION_OK (botDispatches=${botDispatches.length}, mcpReplies=1, dwsReplies=${dwsReplies.length}, notifications=${notifications.length})`
    );
  } finally {
    await engine.shutdown();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
