import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageDebouncer } from '../src/pipeline/debouncer.ts';
import { createDefaultConfig } from '../src/core/store.ts';
import type { DingTalkImEvent, MessageBatch } from '../src/types.ts';

function mkEv(id: string, conv: string, sender: string, content: string): DingTalkImEvent {
  return {
    eventId: id,
    scope: 'group',
    conversationId: conv,
    senderName: sender,
    senderOpenDingtalkId: `od_${sender}`,
    messageId: `m_${id}`,
    content,
    timestamp: Date.now()
  };
}

describe('MessageDebouncer', () => {
  it('filters duplicate events, ignored conversations, and low-signal acks', () => {
    const batches: MessageBatch[] = [];
    const filtered: string[] = [];
    const d = new MessageDebouncer({
      onBatch: b => { batches.push(b); },
      onFiltered: (_ev, reason) => { filtered.push(reason); }
    });
    const cfg = createDefaultConfig();
    cfg.ignoreConversations = ['cid_muted'];

    assert.equal(d.ingest(mkEv('e1', 'cid_1', 'A', '收到'), cfg), false);
    assert.equal(d.ingest(mkEv('e2', 'cid_1', 'A', '好的👍'), cfg), false);
    assert.equal(d.ingest(mkEv('e3', 'cid_muted', 'A', '帮我核查一下订单'), cfg), false);
    assert.equal(d.ingest(mkEv('e4', 'cid_1', 'A', '帮忙核查昨天订单数'), cfg, { immediate: true }), true);
    assert.equal(d.ingest(mkEv('e4', 'cid_1', 'A', '帮忙核查昨天订单数'), cfg, { immediate: true }), false);

    assert.equal(batches.length, 1);
    assert.ok(filtered.length >= 4);
    d.dispose();
  });

  it('merges rapid consecutive messages in the same conversation and picks best anchor', async () => {
    const batches: MessageBatch[] = [];
    const d = new MessageDebouncer({ onBatch: b => { batches.push(b); } });
    const cfg = createDefaultConfig();
    cfg.debounceSec = 0.08 as unknown as number;
    cfg.maxWaitSec = 1;

    d.ingest(mkEv('m1', 'cid_merge', 'A', '帮我看一下'), cfg);
    d.ingest(mkEv('m2', 'cid_merge', 'A', '订单中心昨天支付金额对账好像不对，帮忙核查下？'), cfg);

    await new Promise(r => setTimeout(r, 150));
    assert.equal(batches.length, 1);
    assert.equal(batches[0].messages.length, 2);
    assert.equal(batches[0].anchorMessageId, 'm_m2');
    assert.match(batches[0].combinedText, /订单中心昨天支付金额对账/);
    d.dispose();
  });

  it('flushes immediately on urgent triggers', () => {
    const batches: MessageBatch[] = [];
    const d = new MessageDebouncer({ onBatch: b => { batches.push(b); } });
    const cfg = createDefaultConfig();
    cfg.debounceSec = 60;

    d.ingest(mkEv('u1', 'cid_urg', 'SRE', '紧急：线上报错 P0 order-api 挂了'), cfg);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].anchorMessageId, 'm_u1');
    d.dispose();
  });
});
