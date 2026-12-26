import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DingTalkMcpServer } from '../src/mcp/server.ts';

async function postJson(url: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

describe('DingTalkMcpServer', () => {
  it('enforces token auth and serves initialize, tools/list, and tools/call over loopback HTTP', async () => {
    const replies: Array<{ request_id?: string; markdown: string }> = [];
    const srv = new DingTalkMcpServer({
      port: 0,
      token: 'secret_token_123456',
      handlers: {
        onReply: async input => {
          replies.push(input);
          return { ok: true, status: 'pending_approval', draft_id: 'draft_1' };
        },
        onRecent: async ({ limit }) => ({ ok: true, limit: limit ?? 10, items: [{ id: 'dt_1' }] }),
        onStatus: async () => ({ ok: true, listener_running: true, target_bot: '钉钉总管' })
      }
    });

    const url = await srv.start();
    try {
      const badUrl = url.replace('secret_token_123456', 'wrong_token_000000');
      const forbidden = await postJson(badUrl, { jsonrpc: '2.0', id: 1, method: 'ping' });
      assert.equal(forbidden.status, 403);

      const init = await postJson(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.equal(init.status, 200);
      assert.equal((init.json as { result: { serverInfo: { name: string } } }).result.serverInfo.name, 'oneinone-dingtalk');

      const notif = await postJson(url, { jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.equal(notif.status, 202);

      const list = await postJson(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const toolNames = ((list.json as { result: { tools: Array<{ name: string }> } }).result.tools).map(t => t.name);
      assert.deepEqual(toolNames, ['dingtalk_reply', 'dingtalk_recent', 'dingtalk_status']);

      const replyRes = await postJson(url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'dingtalk_reply', arguments: { request_id: 'dt_1', markdown: '收到，已处理' } }
      });
      assert.equal(replyRes.status, 200);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].request_id, 'dt_1');
      const replyPayload = JSON.parse(
        (replyRes.json as { result: { content: Array<{ text: string }> } }).result.content[0].text
      );
      assert.equal(replyPayload.status, 'pending_approval');

      const recentRes = await postJson(url, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'dingtalk_recent', arguments: { limit: 5 } }
      });
      const recentPayload = JSON.parse(
        (recentRes.json as { result: { content: Array<{ text: string }> } }).result.content[0].text
      );
      assert.equal(recentPayload.limit, 5);

      const statusRes = await postJson(url, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'dingtalk_status', arguments: {} }
      });
      const statusPayload = JSON.parse(
        (statusRes.json as { result: { content: Array<{ text: string }> } }).result.content[0].text
      );
      assert.equal(statusPayload.target_bot, '钉钉总管');
    } finally {
      await srv.stop();
    }
  });
});
