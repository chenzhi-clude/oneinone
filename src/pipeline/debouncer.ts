import type { DingTalkImEvent, MessageBatch, PluginConfig } from '../types.ts';

const LOW_SIGNAL_ACK_RE =
  /^(?:收到|好的|好哒|好|行|ok|okay|copy|got it|谢谢|感谢|多谢|嗯+|哦+|哈+|👍|👌|🙏|👏|1|\+1|666)+[\s.!！。~～，,]*$/i;

const URGENT_TRIGGER_RE = /(?:紧急|线上报错|线上故障|P0|P1故障|故障|立刻|马上修复|\/dispatch\b)/i;

interface PendingBucket {
  conversationId: string;
  events: DingTalkImEvent[];
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface DebouncerCallbacks {
  onBatch: (batch: MessageBatch) => void | Promise<void>;
  onFiltered?: (event: DingTalkImEvent, reason: string) => void;
}

function pickAnchorMessage(events: DingTalkImEvent[]): DingTalkImEvent {
  let best = events[0];
  let bestScore = -1;
  for (const ev of events) {
    let score = ev.content.length;
    if (ev.hasImage || (ev.imageRefs && ev.imageRefs.length > 0)) score += 35;
    if (ev.quotedMessage) score += 25;
    if (ev.forwardMessages && ev.forwardMessages.length > 0) score += 30;
    if (URGENT_TRIGGER_RE.test(ev.content)) score += 40;
    if (/[?？]/.test(ev.content)) score += 10;
    if (score >= bestScore) {
      best = ev;
      bestScore = score;
    }
  }
  return best;
}

export function formatBatchText(events: DingTalkImEvent[]): string {
  const parts: string[] = [];
  for (const ev of events) {
    let line = `[${ev.senderName}] ${ev.content}`;
    if (ev.quotedMessage) {
      line += `\n  ↳ 引用 [${ev.quotedMessage.senderName}]: ${ev.quotedMessage.content}`;
    }
    if (ev.forwardMessages && ev.forwardMessages.length > 0) {
      const fw = ev.forwardMessages
        .slice(0, 5)
        .map(m => `  • [${m.senderName}] ${m.content}`)
        .join('\n');
      line += `\n  ↳ 合并转发 (${ev.forwardMessages.length} 条):\n${fw}`;
    }
    parts.push(line);
  }
  return parts.join('\n');
}

export class MessageDebouncer {
  private readonly callbacks: DebouncerCallbacks;
  private readonly buckets = new Map<string, PendingBucket>();
  private readonly dedupeSet = new Set<string>();
  private dedupeOrder: string[] = [];
  private readonly maxDedupeKeys: number;

  constructor(callbacks: DebouncerCallbacks, initialDedupeKeys: string[] = [], maxDedupeKeys: number = 2000) {
    this.callbacks = callbacks;
    this.maxDedupeKeys = maxDedupeKeys;
    for (const key of initialDedupeKeys.slice(-maxDedupeKeys)) {
      if (!this.dedupeSet.has(key)) {
        this.dedupeSet.add(key);
        this.dedupeOrder.push(key);
      }
    }
  }

  getDedupeKeys(): string[] {
    return this.dedupeOrder.slice(-this.maxDedupeKeys);
  }

  ingest(event: DingTalkImEvent, config: PluginConfig, options?: { immediate?: boolean }): boolean {
    if (this.dedupeSet.has(event.eventId)) {
      this.callbacks.onFiltered?.(event, '重复事件已去重');
      return false;
    }
    this.recordDedupe(event.eventId);

    if (config.ignoreConversations.includes(event.conversationId)) {
      this.callbacks.onFiltered?.(event, '会话在忽略名单中');
      return false;
    }
    if (
      config.ignoreSenders.includes(event.senderOpenDingtalkId) ||
      (event.senderUserId ? config.ignoreSenders.includes(event.senderUserId) : false) ||
      config.ignoreSenders.includes(event.senderName)
    ) {
      this.callbacks.onFiltered?.(event, '发送人在忽略名单中');
      return false;
    }

    const stripped = event.content.replace(/@[^\s]+\s*/g, '').trim();
    const hasExtraContext =
      Boolean(event.quotedMessage) ||
      Boolean(event.forwardMessages?.length) ||
      Boolean(event.hasImage) ||
      Boolean(event.imageRefs?.length);
    if (!hasExtraContext && (!stripped || LOW_SIGNAL_ACK_RE.test(stripped))) {
      this.callbacks.onFiltered?.(event, '低信息量确认/表情消息已忽略');
      return false;
    }

    const now = Date.now();
    const existing = this.buckets.get(event.conversationId);
    const debounceMs = Math.max(50, config.debounceSec * 1000);
    const maxWaitSec = config.maxWaitSec ?? Math.max(config.debounceSec * 3, 30);
    const maxWaitMs = Math.max(debounceMs, maxWaitSec * 1000);

    if (existing) {
      existing.events.push(event);
      if (existing.timer) {
        clearTimeout(existing.timer);
        existing.timer = null;
      }
      const elapsed = now - existing.startedAt;
      if (options?.immediate || URGENT_TRIGGER_RE.test(event.content) || elapsed >= maxWaitMs) {
        this.flushConversation(event.conversationId);
      } else {
        const remaining = Math.min(debounceMs, Math.max(50, maxWaitMs - elapsed));
        existing.timer = setTimeout(() => this.flushConversation(event.conversationId), remaining);
      }
      return true;
    }

    const bucket: PendingBucket = {
      conversationId: event.conversationId,
      events: [event],
      startedAt: now,
      timer: null
    };
    this.buckets.set(event.conversationId, bucket);

    if (options?.immediate || URGENT_TRIGGER_RE.test(event.content)) {
      this.flushConversation(event.conversationId);
    } else {
      bucket.timer = setTimeout(() => this.flushConversation(event.conversationId), debounceMs);
    }
    return true;
  }

  flushConversation(conversationId: string): MessageBatch | null {
    const bucket = this.buckets.get(conversationId);
    if (!bucket) return null;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.buckets.delete(conversationId);

    if (bucket.events.length === 0) return null;
    const anchor = pickAnchorMessage(bucket.events);
    const batch: MessageBatch = {
      batchId: `batch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      scope: anchor.scope,
      conversationId: anchor.conversationId,
      senderName: anchor.senderName,
      senderOpenDingtalkId: anchor.senderOpenDingtalkId,
      ...(anchor.senderUserId ? { senderUserId: anchor.senderUserId } : {}),
      anchorMessageId: anchor.messageId,
      messages: bucket.events,
      combinedText: formatBatchText(bucket.events),
      contextMessages: [],
      images: [],
      imageErrors: [],
      startedAt: bucket.startedAt,
      flushedAt: Date.now()
    };
    void this.callbacks.onBatch(batch);
    return batch;
  }

  flushAll(): void {
    const ids = [...this.buckets.keys()];
    for (const id of ids) {
      this.flushConversation(id);
    }
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }

  private recordDedupe(eventId: string): void {
    this.dedupeSet.add(eventId);
    this.dedupeOrder.push(eventId);
    while (this.dedupeOrder.length > this.maxDedupeKeys) {
      const oldest = this.dedupeOrder.shift();
      if (oldest) this.dedupeSet.delete(oldest);
    }
  }
}
