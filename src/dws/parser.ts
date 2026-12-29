import { createHash } from 'node:crypto';
import type { ChatScope, DingTalkImEvent, DwsSelfIdentity, ImageRef, QuotedMessage } from '../types.ts';

const IGNORED_ACTION_TYPE_RE = /(read|recall|reaction|group_updated|member_added|member_exited|disbanded)/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|heic)$/i;
const NON_IMAGE_EXT_RE = /\.(?:pdf|zip|docx?|xlsx?|pptx?|exe|sh|tar|gz|mp4|mp3|wav|avi|mov|rar|7z|csv|txt|json)$/i;
const IMAGE_MSG_TYPE_RE = /(?:picture|image|photo)/i;
const IMAGE_PLACEHOLDER_RE = /(?:\[图片\]|\[image\]|\[photo\])/i;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function asString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function asTimestamp(val: unknown, fallback: number): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 10_000_000_000 ? val * 1000 : val;
  }
  if (typeof val === 'string' && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num)) return num < 10_000_000_000 ? num * 1000 : num;
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function isImageCandidate(fileName?: string, mimeType?: string, msgType?: string): boolean {
  const f = (fileName || '').trim().toLowerCase();
  const m = (mimeType || '').trim().toLowerCase();
  const t = (msgType || '').trim().toLowerCase();

  if (f && NON_IMAGE_EXT_RE.test(f)) return false;
  if (m && m.startsWith('image/')) return true;
  if (f && IMAGE_EXT_RE.test(f)) return true;
  if (t && IMAGE_MSG_TYPE_RE.test(t)) return true;
  return false;
}

function extractContent(rawContent: unknown): string {
  if (typeof rawContent === 'string') return rawContent.trim();
  const obj = asRecord(rawContent);
  if (!obj) return '';
  const candidates = [obj.text, obj.markdown, obj.content, obj.title];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    const nested = asRecord(c);
    if (nested && typeof nested.text === 'string' && nested.text.trim()) return nested.text.trim();
  }
  return '';
}

function extractImageRefs(
  rec: Record<string, unknown>,
  source: 'direct' | 'quoted' | 'forwarded',
  bindMessageId: string,
  bindConversationId: string
): ImageRef[] {
  const refs: ImageRef[] = [];
  const msgType = asString(rec.msg_type || rec.msgType || rec.content_type || rec.contentType);
  const contentObj = asRecord(rec.content);

  const inspectList = (arr: unknown, defaultType: 'mediaId' | 'fileId' | 'unknown') => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      const obj = asRecord(item);
      if (!obj) continue;
      const fileName = asString(obj.file_name || obj.fileName || obj.name || obj.filename);
      const mimeType = asString(obj.mime_type || obj.mimeType || obj.content_type || obj.contentType);
      const kind = asString(obj.type || obj.resource_type || obj.resourceType || obj.kind);
      if (!isImageCandidate(fileName, mimeType, kind || msgType)) {
        // Explicit image lists (without extension/mime metadata) still qualify unless non-image extension
        if (defaultType !== 'mediaId' || (fileName && NON_IMAGE_EXT_RE.test(fileName))) {
          continue;
        }
      }

      const rawType = asString(obj.resource_type || obj.resourceType || obj.id_type || obj.idType || obj.type).toLowerCase();
      const mediaId = asString(obj.media_id || obj.mediaId || obj.download_code || obj.downloadCode);
      const fileId = asString(obj.file_id || obj.fileId);
      const genericId = asString(obj.resource_id || obj.resourceId || obj.id);

      let resourceType: ImageRef['resourceType'] = defaultType;
      let resourceId = '';
      if (rawType === 'fileid' || (!mediaId && fileId)) {
        resourceType = 'fileId';
        resourceId = fileId || genericId;
      } else if (rawType === 'mediaid' || mediaId) {
        resourceType = 'mediaId';
        resourceId = mediaId || genericId;
      } else if (genericId) {
        resourceId = genericId;
      }

      const dl = asRecord(obj.download);
      const downloadArgs =
        dl && dl.ready === true && Array.isArray(dl.arguments)
          ? dl.arguments.map(String).filter(Boolean)
          : undefined;

      refs.push({
        resourceType,
        ...(resourceId ? { resourceId } : {}),
        messageId: bindMessageId,
        conversationId: bindConversationId,
        source,
        ...(fileName ? { fileName } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(downloadArgs && downloadArgs.length > 0 ? { downloadArgs } : {})
      });
    }
  };

  inspectList(rec.resource_refs ?? rec.resourceRefs, 'unknown');
  inspectList(rec.attachments, 'fileId');
  inspectList(rec.images, 'mediaId');

  // Check direct media_id / download_code on the record or content object
  const directMediaId = asString(
    rec.media_id || rec.mediaId || rec.download_code || rec.downloadCode ||
    contentObj?.media_id || contentObj?.mediaId || contentObj?.download_code || contentObj?.downloadCode
  );
  const directFileName = asString(rec.file_name || rec.fileName || contentObj?.file_name || contentObj?.fileName);
  const directMime = asString(rec.mime_type || rec.mimeType || contentObj?.mime_type || contentObj?.mimeType);
  if (directMediaId && !refs.some(r => r.resourceId === directMediaId)) {
    if (!directFileName || !NON_IMAGE_EXT_RE.test(directFileName)) {
      refs.push({
        resourceType: 'mediaId',
        resourceId: directMediaId,
        messageId: bindMessageId,
        conversationId: bindConversationId,
        source,
        ...(directFileName ? { fileName: directFileName } : {}),
        ...(directMime ? { mimeType: directMime } : {})
      });
    }
  }

  return refs;
}

function parseQuoted(
  val: unknown,
  source: 'quoted' | 'forwarded',
  outerMessageId: string,
  outerConversationId: string
): QuotedMessage | undefined {
  const rec = asRecord(val);
  if (!rec) return undefined;
  const messageId = asString(rec.message_id || rec.messageId);
  const conversationId = asString(rec.conversation_id || rec.conversationId);
  const msgType = asString(rec.msg_type || rec.msgType || rec.content_type || rec.contentType);
  // Per official dws rule: quoted keeps its own IDs; forwarded binds download identity to outermost readable message!
  const bindMsgId = source === 'quoted' ? (messageId || outerMessageId) : outerMessageId;
  const bindConvId = source === 'quoted' ? (conversationId || outerConversationId) : outerConversationId;

  const imageRefs = extractImageRefs(rec, source, bindMsgId, bindConvId);
  let content = extractContent(rec.content ?? rec.text);
  const hasImage =
    imageRefs.length > 0 ||
    IMAGE_MSG_TYPE_RE.test(msgType) ||
    IMAGE_PLACEHOLDER_RE.test(content);

  if (!content && hasImage) content = '[图片]';
  if (!content && !hasImage) return undefined;

  return {
    messageId,
    conversationId,
    senderName: asString(rec.sender || rec.sender_name || rec.senderName) || '未知成员',
    senderOpenDingtalkId: asString(rec.sender_open_dingtalk_id || rec.senderOpenDingtalkId),
    content,
    timestamp: asTimestamp(rec.create_time ?? rec.timestamp, Date.now()),
    ...(imageRefs.length > 0 ? { imageRefs } : {}),
    ...(hasImage ? { hasImage: true } : {})
  };
}

export function parseDwsNdjsonLine(line: string, scope: ChatScope): DingTalkImEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const rec = asRecord(parsed);
  if (!rec) return null;

  // Support optional transport envelope { data: "<json>" | { ... } } or { payload: { ... } }
  let root = rec;
  if (!rec.conversation_id && !rec.open_conversation_id && !rec.content) {
    let inner: Record<string, unknown> | null = null;
    if (typeof rec.data === 'string') {
      try {
        inner = asRecord(JSON.parse(rec.data));
      } catch {
        return null;
      }
    } else {
      inner = asRecord(rec.data) ?? asRecord(rec.payload);
    }
    if (inner) {
      root = {
        ...(rec.type !== undefined ? { type: rec.type } : {}),
        ...(rec.event_type !== undefined ? { event_type: rec.event_type } : {}),
        ...(rec.eventKey !== undefined ? { eventKey: rec.eventKey } : {}),
        ...(rec.event_id !== undefined ? { event_id: rec.event_id } : {}),
        ...(rec.eventId !== undefined ? { eventId: rec.eventId } : {}),
        ...(rec.timestamp !== undefined ? { timestamp: rec.timestamp } : {}),
        ...(rec.event_time !== undefined ? { event_time: rec.event_time } : {}),
        ...inner
      };
    }
  }

  const type = asString(root.type || root.event_type || root.eventKey);
  if (type && IGNORED_ACTION_TYPE_RE.test(type)) {
    return null;
  }

  const conversationId = asString(root.conversation_id || root.open_conversation_id || root.conversationId);
  const senderOpenDingtalkId = asString(root.sender_open_dingtalk_id || root.senderOpenDingtalkId);
  const senderUserId = asString(root.sender_user_id || root.senderUserId || root.sender_id || root.senderId);
  const senderUnionId = asString(root.sender_union_id || root.senderUnionId);
  const direction = asString(root.direction).toLowerCase();
  const senderType = asString(root.sender_type || root.senderType).toLowerCase();
  const isSelf =
    root.is_self === true ||
    root.isSelf === true ||
    root.from_me === true ||
    root.fromMe === true ||
    root.self_sent === true ||
    root.selfSent === true ||
    direction === 'outbound' ||
    direction === 'out' ||
    direction === 'sent' ||
    senderType === 'self';
  const senderName = asString(root.sender || root.sender_name || root.senderName) || '未知联系人';
  const rawMsgType = asString(root.msg_type || root.msgType || root.content_type || root.contentType);
  let content = extractContent(root.content ?? root.text ?? root.message);
  const messageId = asString(root.message_id || root.open_message_id || root.messageId);
  const now = Date.now();
  const timestamp = asTimestamp(root.event_time ?? root.create_time ?? root.timestamp, now);

  if (!conversationId && !senderOpenDingtalkId && !senderUserId) {
    return null;
  }

  const effectiveConvId = conversationId || senderOpenDingtalkId || senderUserId;
  const fallbackHash = createHash('sha256')
    .update(`${scope}|${effectiveConvId}|${senderOpenDingtalkId || senderUserId}|${timestamp}|${content}|${rawMsgType}`)
    .digest('hex')
    .slice(0, 16);

  const eventId = asString(root.event_id || root.eventId) || messageId || `evt_${fallbackHash}`;
  const effectiveMsgId = messageId || eventId;

  const directImageRefs = extractImageRefs(root, 'direct', effectiveMsgId, effectiveConvId);
  const quotedMessage = parseQuoted(root.quoted_message, 'quoted', effectiveMsgId, effectiveConvId);
  const forwardMessages = Array.isArray(root.forward_messages)
    ? root.forward_messages
        .map(item => parseQuoted(item, 'forwarded', effectiveMsgId, effectiveConvId))
        .filter((m): m is QuotedMessage => Boolean(m))
    : undefined;

  const allImageRefs: ImageRef[] = [
    ...directImageRefs,
    ...(quotedMessage?.imageRefs ?? []),
    ...(forwardMessages?.flatMap(m => m.imageRefs ?? []) ?? [])
  ];

  const hasImage =
    allImageRefs.length > 0 ||
    IMAGE_MSG_TYPE_RE.test(rawMsgType) ||
    IMAGE_PLACEHOLDER_RE.test(content) ||
    Boolean(quotedMessage?.hasImage) ||
    Boolean(forwardMessages?.some(m => m.hasImage));

  if (!content && hasImage) {
    content = '[图片]';
  }

  if (!content && !quotedMessage && (!forwardMessages || forwardMessages.length === 0) && !hasImage) {
    return null;
  }

  return {
    eventId,
    scope,
    conversationId: effectiveConvId,
    senderName,
    senderOpenDingtalkId,
    ...(senderUserId ? { senderUserId } : {}),
    ...(senderUnionId ? { senderUnionId } : {}),
    ...(isSelf ? { isSelf: true } : {}),
    messageId: effectiveMsgId,
    content,
    timestamp,
    ...(allImageRefs.length > 0 ? { imageRefs: allImageRefs } : {}),
    ...(hasImage ? { hasImage: true } : {}),
    ...(quotedMessage ? { quotedMessage } : {}),
    ...(forwardMessages && forwardMessages.length > 0 ? { forwardMessages } : {}),
    raw: root
  };
}

export interface DwsStderrSignal {
  ready: boolean;
  subscribeId?: string;
  eventKey?: string;
  terminalHold: boolean;
  cooldown: boolean;
  retryable?: 'true' | 'false' | 'unknown';
  retryAfterSeconds?: number;
}

export function parseDwsStderrLine(line: string): DwsStderrSignal {
  const signal: DwsStderrSignal = {
    ready: false,
    terminalHold: /terminal_hold/i.test(line),
    cooldown: /\bcooldown\b/i.test(line)
  };

  if (/\[event\]\s+ready\b/i.test(line)) {
    signal.ready = true;
    const subMatch = line.match(/subscribe_id=([^\s]+)/i);
    if (subMatch) signal.subscribeId = subMatch[1];
    const keyMatch = line.match(/event_key=([^\s]+)/i);
    if (keyMatch) signal.eventKey = keyMatch[1];
  }

  const retryMatch = line.match(/retryable=(true|false|unknown)/i);
  if (retryMatch) {
    signal.retryable = retryMatch[1].toLowerCase() as 'true' | 'false' | 'unknown';
  }

  const afterMatch = line.match(/retry_after_seconds=(\d+)/i);
  if (afterMatch) {
    signal.retryAfterSeconds = Number(afterMatch[1]);
  }

  return signal;
}

export function isSelfSentEvent(event: DingTalkImEvent, self?: DwsSelfIdentity): boolean {
  if (event.isSelf === true) return true;
  if (!self) return false;

  const evOpenId = (event.senderOpenDingtalkId || '').trim();
  const evUserId = (event.senderUserId || '').trim();
  const evUnionId = (event.senderUnionId || '').trim();

  const selfOpenId = (self.openDingTalkId || '').trim();
  const selfUserId = (self.userId || '').trim();
  const selfUnionId = (self.unionId || '').trim();
  const selfName = (self.name || '').trim();

  if (selfOpenId && evOpenId && evOpenId === selfOpenId) return true;
  if (selfUserId && ((evUserId && evUserId === selfUserId) || (evOpenId && evOpenId === selfUserId))) return true;
  if (selfUnionId && evUnionId && evUnionId === selfUnionId) return true;

  if (!evOpenId && !evUserId && !evUnionId && selfName && (event.senderName || '').trim() === selfName) {
    return true;
  }
  return false;
}

function unescapeCurrentDOpenDingTalkID(value: string): string | null {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch !== 'i') {
      if (!/[0-9A-Za-z]/.test(ch)) return null;
      out += ch;
      continue;
    }
    if (i + 1 >= value.length) return null;
    i += 1;
    const next = value[i];
    if (next === 'i') out += 'i';
    else if (next === 'P') out += '+';
    else if (next === 'S') out += '/';
    else if (next === 'E') out += '=';
    else return null;
  }
  return out;
}

function escapeCurrentDOpenDingTalkID(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === 'i') out += 'ii';
    else if (ch === '+') out += 'iP';
    else if (ch === '/') out += 'iS';
    else if (ch === '=') out += 'iE';
    else out += ch;
  }
  return out;
}

export function looksLikeOpenDingTalkId(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('D')) return false;
  const encoded = unescapeCurrentDOpenDingTalkID(trimmed.slice(1));
  if (!encoded) return false;
  const ciphertext = Buffer.from(encoded, 'base64');
  if (ciphertext.length === 0 || ciphertext.length % 8 !== 0) return false;
  const canonicalB64 = ciphertext.toString('base64');
  if (canonicalB64 !== encoded) return false;
  return escapeCurrentDOpenDingTalkID(canonicalB64) === trimmed.slice(1);
}

export interface DwsReplyTarget {
  scope: ChatScope;
  conversationId?: string;
  senderOpenDingtalkId?: string;
  senderUserId?: string;
  replyToMessageId?: string;
}

export function formatDwsReplyRoute(target: DwsReplyTarget, args: string[]): string {
  const flag = args.includes('--open-dingtalk-id')
    ? '--open-dingtalk-id'
    : args.includes('--group')
      ? '--group'
      : args.includes('--user')
        ? '--user'
        : '(unknown)';
  const idx = args.indexOf(flag);
  const rawVal = idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
  const masked =
    rawVal.length <= 6
      ? rawVal ? '***' : ''
      : `${rawVal.slice(0, 3)}…${rawVal.slice(-3)}`;
  return `scope=${target.scope} ${flag} ${masked}`.trim();
}

export function buildDwsReplyArgs(
  target: DwsReplyTarget,
  content: string,
  profile?: string,
  useQuoteReply: boolean = false
): string[] {
  const args: string[] = [];
  if (profile && profile.trim()) {
    args.push('--profile', profile.trim());
  }

  const convId = (target.conversationId || '').trim();
  const openId = (target.senderOpenDingtalkId || '').trim();
  const userId = (target.senderUserId || '').trim();
  // parseDwsNdjsonLine may fall back conversationId to senderOpenDingtalkId/senderUserId
  // when an incoming event lacks conversation_id; never forward a sender ID to --group.
  const realConvId =
    convId && convId !== openId && convId !== userId ? convId : '';

  if (useQuoteReply && target.scope === 'group' && realConvId && target.replyToMessageId) {
    args.push(
      'chat',
      '+messages-reply',
      '--group',
      realConvId,
      '--message-id',
      target.replyToMessageId,
      '--markdown',
      content,
      '--yes',
      '-f',
      'json'
    );
    return args;
  }

  if (target.scope === 'group') {
    if (!realConvId) {
      throw new Error('缺少真实 conversation_id，拒绝发送群回复');
    }
    args.push(
      'chat',
      '+messages-send',
      '--as',
      'user',
      '--group',
      realConvId,
      '--markdown',
      content,
      '--yes',
      '-f',
      'json'
    );
    return args;
  }

  if (openId && looksLikeOpenDingTalkId(openId)) {
    args.push(
      'chat',
      '+messages-send',
      '--as',
      'user',
      '--open-dingtalk-id',
      openId,
      '--markdown',
      content,
      '--yes',
      '-f',
      'json'
    );
    return args;
  }

  if (realConvId) {
    args.push(
      'chat',
      '+messages-send',
      '--as',
      'user',
      '--group',
      realConvId,
      '--markdown',
      content,
      '--yes',
      '-f',
      'json'
    );
    return args;
  }

  if (userId) {
    args.push(
      'chat',
      '+messages-send',
      '--as',
      'user',
      '--user',
      userId,
      '--markdown',
      content,
      '--yes',
      '-f',
      'json'
    );
    return args;
  }

  if (openId) {
    throw new Error('单聊发送人的 openDingTalkId 不符合当前 D 版本格式，且缺少真实 conversation_id 或 userId，拒绝发送');
  }

  throw new Error('缺少真实会话或用户 ID，拒绝发送单聊回复');
}

export function buildDwsListenArgs(scope: ChatScope, profile?: string): string[] {
  const args: string[] = [];
  if (profile && profile.trim()) {
    args.push('--profile', profile.trim());
  }
  args.push(
    'event',
    '+listen-im',
    '--kind',
    scope === 'direct' ? 'all-direct' : 'all-group',
    '-f',
    'ndjson'
  );
  return args;
}

export function buildDwsResourceDownloadArgs(
  ref: ImageRef,
  outputRelPath: string,
  profile?: string
): string[] {
  const prefix = profile && profile.trim() ? ['--profile', profile.trim()] : [];
  if (ref.downloadArgs && ref.downloadArgs.length > 0) {
    const args = [...prefix, ...ref.downloadArgs];
    if (!args.includes('--output')) {
      args.push('--output', outputRelPath);
    }
    return args;
  }
  if (!ref.resourceId) {
    throw new Error('缺少 resourceId，无法构造 +messages-resource-download 参数');
  }
  const typeFlag = ref.resourceType === 'fileId' ? 'fileId' : 'mediaId';
  const args = [
    ...prefix,
    'chat',
    '+messages-resource-download',
    '--type',
    typeFlag,
    '--resource-id',
    ref.resourceId,
    '--message-id',
    ref.messageId
  ];
  if (ref.conversationId) {
    args.push('--open-conversation-id', ref.conversationId);
  }
  args.push('--output', outputRelPath);
  return args;
}

export function buildDwsMgetDownloadArgs(
  _conversationId: string,
  messageIds: string[],
  outputRelDir: string,
  profile?: string
): string[] {
  const prefix = profile && profile.trim() ? ['--profile', profile.trim()] : [];
  return [
    ...prefix,
    'chat',
    '+messages-mget',
    '--msg-ids',
    messageIds.join(','),
    '--download-resources',
    '--output-dir',
    outputRelDir,
    '-f',
    'json'
  ];
}
