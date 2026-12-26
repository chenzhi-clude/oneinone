import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { MessageBatch } from '../src/types.ts';
import { buildCleanChildEnv, resolveDwsBinary, resolveOrcaBinary } from '../src/dws/client.ts';
import {
  attachDingTalkToolToBot,
  deliverBatchToBot,
  discoverLocalOrcaBots,
  findBotHomeWorkspace
} from '../src/orca/bot-bridge.ts';

describe('bot-bridge & cross-platform CLI resolution', () => {
  it('resolves Windows dws.exe paths and ORCA_CLI_COMMAND', () => {
    const existing = new Set([
      'C:\\Users\\Admin\\.local\\bin\\dws.exe',
      'C:\\Users\\Admin\\AppData\\Local\\dws\\dws.exe'
    ]);
    const foundLocalBin = resolveDwsBinary('', {
      platform: 'win32',
      homeDir: 'C:\\Users\\Admin',
      envPath: 'C:\\Windows\\System32',
      localAppData: 'C:\\Users\\Admin\\AppData\\Local',
      isExecutable: p => existing.has(p)
    });
    assert.equal(foundLocalBin, 'C:\\Users\\Admin\\.local\\bin\\dws.exe');

    const onlyAppData = resolveDwsBinary('', {
      platform: 'win32',
      homeDir: 'C:\\Users\\Admin',
      envPath: '',
      localAppData: 'C:\\Users\\Admin\\AppData\\Local',
      isExecutable: p => p === 'C:\\Users\\Admin\\AppData\\Local\\dws\\dws.exe'
    });
    assert.equal(onlyAppData, 'C:\\Users\\Admin\\AppData\\Local\\dws\\dws.exe');

    assert.equal(
      resolveOrcaBinary('', { ORCA_CLI_COMMAND: 'C:\\Program Files\\Orca\\orca.exe' }),
      'C:\\Program Files\\Orca\\orca.exe'
    );
    assert.equal(resolveOrcaBinary('custom-orca', { ORCA_CLI_COMMAND: 'ignored' }), 'custom-orca');
  });

  it('skips Windows desktop Orca.exe, picks resources\\bin\\orca.exe, and cleans Electron/Bun env vars', () => {
    const desktopExe = 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\Orca.exe';
    const cliExe = 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe';
    const appAsar = 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\app.asar';
    const files = new Set([desktopExe, cliExe, appAsar]);

    // 1. Unset ORCA_CLI_COMMAND with cwd & execPath at desktop install dir
    assert.equal(
      resolveOrcaBinary('', {
        platform: 'win32',
        env: {
          PATH: 'C:\\Windows\\System32',
          LOCALAPPDATA: 'C:\\Users\\Admin\\AppData\\Local',
          USERPROFILE: 'C:\\Users\\Admin'
        },
        execPath: desktopExe,
        cwd: 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca',
        isExecutable: p => files.has(p),
        exists: p => files.has(p)
      }),
      cliExe
    );

    // 2. PATH puts desktop install dir before resources\bin AND ORCA_CLI_COMMAND points to desktop Orca.exe
    assert.equal(
      resolveOrcaBinary('', {
        platform: 'win32',
        env: {
          ORCA_CLI_COMMAND: 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\orca.exe',
          PATH: 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca;C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\bin',
          LOCALAPPDATA: 'C:\\Users\\Admin\\AppData\\Local',
          USERPROFILE: 'C:\\Users\\Admin'
        },
        execPath: 'C:\\Other\\Electron.exe',
        cwd: 'C:\\Temp',
        isExecutable: p => files.has(p) || p.toLowerCase() === desktopExe.toLowerCase(),
        exists: p => files.has(p)
      }),
      cliExe
    );

    // 3. Strips ELECTRON_RUN_AS_NODE (case-insensitive on win32) and BUN_BE_BUN while keeping Orca vars
    const cleaned = buildCleanChildEnv(
      {
        PATH: 'C:\\Windows\\System32',
        ORCA_USER_DATA_PATH: 'C:\\Users\\Admin\\AppData\\Roaming\\Orca',
        electron_run_as_node: '1',
        ELECTRON_RUN_AS_NODE: '1',
        BUN_BE_BUN: '1'
      },
      'win32'
    );
    assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(cleaned.electron_run_as_node, undefined);
    assert.equal(cleaned.BUN_BE_BUN, undefined);
    assert.equal(cleaned.ORCA_USER_DATA_PATH, 'C:\\Users\\Admin\\AppData\\Roaming\\Orca');
    assert.equal(cleaned.PATH, 'C:\\Windows\\System32');
  });

  it('discovers local Orca bots from bot.json and SOUL.md and matches home workspace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oneinone-bots-'));
    try {
      const botDir = join(root, 'dingtalk-master');
      mkdirSync(botDir, { recursive: true });
      writeFileSync(
        join(botDir, 'bot.json'),
        JSON.stringify({ id: 'bot_1', name: '钉钉总管', agent: 'claude' }),
        'utf8'
      );
      writeFileSync(
        join(botDir, 'SOUL.md'),
        '# 钉钉总管\n\n负责接收并分诊来自钉钉的消息。\n\n## 其他\n忽略',
        'utf8'
      );

      const bots = await discoverLocalOrcaBots({ botsDir: root });
      assert.equal(bots.length, 1);
      assert.equal(bots[0].name, '钉钉总管');
      assert.equal(bots[0].agent, 'claude');
      assert.equal(bots[0].dirName, 'dingtalk-master');
      assert.match(bots[0].purpose || '', /负责接收并分诊来自钉钉的消息/);

      const ws = findBotHomeWorkspace(
        [
          {
            id: 'ws_1',
            kind: 'folder',
            name: 'dingtalk-master',
            path: 'C:\\Users\\Admin\\.orca\\bots\\dingtalk-master\\',
            branch: null,
            hostId: 'local'
          }
        ],
        'dingtalk-master'
      );
      assert.equal(ws?.id, 'ws_1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('attaches dingtalk MCP tool, skips when matching, and replaces stale URL', async () => {
    const calls: string[][] = [];
    let currentOwn: Array<{ name: string; detail: string }> = [];

    const mockExec = async (_cmd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === '--bot') {
        return { stdout: JSON.stringify({ result: { own: currentOwn } }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'rm') {
        currentOwn = [];
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'add') {
        currentOwn = [{ name: 'dingtalk', detail: args[3] }];
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    };

    // 1. Not attached -> add
    const first = await attachDingTalkToolToBot('orca', '钉钉总管', 'http://127.0.0.1:19831/mcp/tok1', mockExec);
    assert.deepEqual(first, { attached: true, replaced: false });
    assert.equal(calls.some(a => a[2] === 'add' && a[3] === 'http://127.0.0.1:19831/mcp/tok1'), true);

    // 2. Already matching -> skip
    calls.length = 0;
    const second = await attachDingTalkToolToBot('orca', '钉钉总管', 'http://127.0.0.1:19831/mcp/tok1', mockExec);
    assert.deepEqual(second, { attached: true, replaced: false });
    assert.equal(calls.length, 1);

    // 3. Stale URL -> rm then add
    calls.length = 0;
    const third = await attachDingTalkToolToBot('orca', '钉钉总管', 'http://127.0.0.1:20001/mcp/tok1', mockExec);
    assert.deepEqual(third, { attached: true, replaced: true });
    assert.equal(calls[1][2], 'rm');
    assert.equal(calls[2][2], 'add');
    assert.equal(calls[2][3], 'http://127.0.0.1:20001/mcp/tok1');
  });

  it('delivers batch via --body-file with --file screenshot, handles --chat mode, and deletes temp body file', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'oneinone-handoff-test-'));
    try {
      const shotPath = join(tempDir, 'bug_shot.png');
      writeFileSync(shotPath, 'fake-png');
      let capturedArgs: string[] = [];
      let capturedBody = '';
      let bodyPath = '';

      const batch: MessageBatch = {
        batchId: 'batch_1',
        scope: 'group',
        conversationId: 'cid_ops',
        senderName: '张三',
        senderOpenDingtalkId: 'u_001',
        anchorMessageId: 'msg_1',
        messages: [
          {
            eventId: 'ev_1',
            scope: 'group',
            conversationId: 'cid_ops',
            senderName: '张三',
            senderOpenDingtalkId: 'u_001',
            messageId: 'msg_1',
            content: '登录接口报错，见截图',
            timestamp: Date.now()
          }
        ],
        combinedText: '[张三] 登录接口报错，见截图',
        contextMessages: [],
        images: [{ localPath: shotPath, messageId: 'msg_1', source: 'direct', fileName: 'bug_shot.png' }],
        imageErrors: [],
        startedAt: Date.now(),
        flushedAt: Date.now()
      };

      const res = await deliverBatchToBot({
        orcaCliPath: 'orca',
        targetBot: '钉钉总管',
        batch,
        requestId: 'dt_test_1',
        replyMode: 'confirm',
        chatMode: 'per-chat',
        tempDir,
        execFileFn: async (_cmd, args) => {
          capturedArgs = args;
          const idx = args.indexOf('--body-file');
          bodyPath = args[idx + 1];
          capturedBody = readFileSync(bodyPath, 'utf8');
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { message: { id: 'm_1', to_handle: 'orca_session_id:sess_abc' } }
            }),
            stderr: ''
          };
        }
      });

      assert.equal(res.messageId, 'm_1');
      assert.equal(res.chatId, 'sess_abc');
      assert.equal(capturedArgs.includes('--from'), true);
      assert.equal(capturedArgs[capturedArgs.indexOf('--from') + 1], 'oneinone-dingtalk');
      assert.equal(capturedArgs.includes('--to'), true);
      assert.equal(capturedArgs[capturedArgs.indexOf('--to') + 1], 'bot:钉钉总管');
      assert.equal(capturedArgs[capturedArgs.indexOf('--chat') + 1], 'new');
      assert.equal(capturedArgs[capturedArgs.indexOf('--file') + 1], shotPath);
      assert.match(capturedBody, /request_id: `dt_test_1`/);
      assert.match(capturedBody, /dingtalk_reply/);
      assert.match(capturedBody, /登录接口报错/);
      assert.equal(existsSync(bodyPath), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
