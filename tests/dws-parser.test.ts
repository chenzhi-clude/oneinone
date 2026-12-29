import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDwsListenArgs,
  buildDwsMgetDownloadArgs,
  buildDwsReplyArgs,
  buildDwsResourceDownloadArgs,
  formatDwsReplyRoute,
  isSelfSentEvent,
  looksLikeOpenDingTalkId,
  parseDwsNdjsonLine,
  parseDwsStderrLine
} from '../src/dws/parser.ts';

describe('dws parser', () => {
  it('parses flattened NDJSON message with quoted and forwarded messages', () => {
    const line = JSON.stringify({
      type: 'user_im_message_receive_group_all',
      event_id: 'evt_1',
      message_id: 'msg_1',
      conversation_id: 'cid_abc',
      sender: '张三',
      sender_open_dingtalk_id: 'od_123',
      content: '帮忙看下这个问题',
      event_time: 1700000000,
      quoted_message: {
        message_id: 'msg_0',
        conversation_id: 'cid_abc',
        sender: '李四',
        sender_open_dingtalk_id: 'od_456',
        content: '支付回调 500 报错',
        create_time: 1699999900
      },
      forward_messages: [
        { message_id: 'fm_1', conversation_id: 'cid_abc', sender: '王五', content: '订单 9981 没入账' }
      ]
    });
    const ev = parseDwsNdjsonLine(line, 'group');
    assert.ok(ev);
    assert.equal(ev.eventId, 'evt_1');
    assert.equal(ev.conversationId, 'cid_abc');
    assert.equal(ev.senderOpenDingtalkId, 'od_123');
    assert.equal(ev.timestamp, 1700000000 * 1000);
    assert.equal(ev.quotedMessage?.content, '支付回调 500 报错');
    assert.equal(ev.forwardMessages?.length, 1);
  });

  it('ignores non-message action events and malformed lines', () => {
    assert.equal(parseDwsNdjsonLine('not json', 'group'), null);
    assert.equal(
      parseDwsNdjsonLine(
        JSON.stringify({ type: 'user_im_message_read_group', conversation_id: 'cid_1', content: 'read' }),
        'group'
      ),
      null
    );
    assert.equal(
      parseDwsNdjsonLine(
        JSON.stringify({ type: 'user_im_message_reaction_group', conversation_id: 'cid_1', content: '👍' }),
        'group'
      ),
      null
    );
  });

  it('parses stderr ready, retryable, and terminal_hold signals', () => {
    const ready = parseDwsStderrLine('[event] ready event_key=user_im_message_receive_group_all bus_pid=123 subscribe_id=sub_99');
    assert.equal(ready.ready, true);
    assert.equal(ready.subscribeId, 'sub_99');

    const retry = parseDwsStderrLine('error: rate limited retryable=true retry_after_seconds=12');
    assert.equal(retry.retryable, 'true');
    assert.equal(retry.retryAfterSeconds, 12);

    const hold = parseDwsStderrLine('subscription failed: terminal_hold active');
    assert.equal(hold.terminalHold, true);
  });

  it('builds exact ID-based reply and listen args without display names', () => {
    const validOpenId = 'DAAAAAAAAAAAiE';
    assert.equal(looksLikeOpenDingTalkId(validOpenId), true);
    assert.equal(looksLikeOpenDingTalkId('Dabcdef123456'), false);
    assert.equal(looksLikeOpenDingTalkId('cid_dm_only'), false);

    assert.deepEqual(buildDwsListenArgs('direct', 'corp_a'), [
      '--profile', 'corp_a', 'event', '+listen-im', '--kind', 'all-direct', '-f', 'ndjson'
    ]);
    assert.deepEqual(
      buildDwsReplyArgs({ scope: 'group', conversationId: 'cid_xyz', senderOpenDingtalkId: 'od_1' }, '已处理', 'corp_a'),
      ['--profile', 'corp_a', 'chat', '+messages-send', '--as', 'user', '--group', 'cid_xyz', '--markdown', '已处理', '--yes', '-f', 'json']
    );
    const dmArgs = buildDwsReplyArgs({ scope: 'direct', conversationId: 'cid_dm', senderOpenDingtalkId: validOpenId }, '好的');
    assert.deepEqual(
      dmArgs,
      ['chat', '+messages-send', '--as', 'user', '--open-dingtalk-id', validOpenId, '--markdown', '好的', '--yes', '-f', 'json']
    );
    assert.equal(formatDwsReplyRoute({ scope: 'direct', senderOpenDingtalkId: validOpenId }, dmArgs), 'scope=direct --open-dingtalk-id DAA…AiE');
    // Non-canonical D-prefixed openDingTalkId falls back to real conversationId (--group)
    assert.deepEqual(
      buildDwsReplyArgs({ scope: 'direct', conversationId: 'cid_dm_only', senderOpenDingtalkId: 'Dabcdef123456' }, '收到'),
      ['chat', '+messages-send', '--as', 'user', '--group', 'cid_dm_only', '--markdown', '收到', '--yes', '-f', 'json']
    );
    // Synthesized conversationId equal to senderUserId must NOT be passed to --group
    assert.deepEqual(
      buildDwsReplyArgs({ scope: 'direct', conversationId: '012345', senderUserId: '012345' }, '收到'),
      ['chat', '+messages-send', '--as', 'user', '--user', '012345', '--markdown', '收到', '--yes', '-f', 'json']
    );
    // Synthesized conversationId equal to invalid openDingTalkId must fail locally instead of hitting --group/--open-dingtalk-id
    assert.throws(
      () => buildDwsReplyArgs({ scope: 'direct', conversationId: 'Dabcdef123456', senderOpenDingtalkId: 'Dabcdef123456' }, '收到'),
      /openDingTalkId/
    );
    // Group event missing real conversationId must fail locally
    assert.throws(
      () => buildDwsReplyArgs({ scope: 'group', conversationId: '012345', senderUserId: '012345' }, '收到'),
      /conversation_id/
    );
    assert.deepEqual(
      buildDwsReplyArgs(
        { scope: 'group', conversationId: 'cid_xyz', senderOpenDingtalkId: 'od_1', replyToMessageId: 'msg_7' },
        '引用回复',
        '',
        true
      ),
      ['chat', '+messages-reply', '--group', 'cid_xyz', '--message-id', 'msg_7', '--markdown', '引用回复', '--yes', '-f', 'json']
    );
  });

  it('keeps sender_id separate as senderUserId and detects self-sent events', () => {
    const parsed = parseDwsNdjsonLine(
      JSON.stringify({
        message_id: 'msg_out_1',
        conversation_id: 'cid_dm_1',
        sender: '我',
        sender_id: 'staff_007',
        sender_union_id: 'union_007',
        direction: 'outbound',
        content: '我发给你的私聊'
      }),
      'direct'
    );
    assert.ok(parsed);
    assert.equal(parsed.senderOpenDingtalkId, '');
    assert.equal(parsed.senderUserId, 'staff_007');
    assert.equal(parsed.senderUnionId, 'union_007');
    assert.equal(parsed.isSelf, true);
    assert.equal(isSelfSentEvent(parsed), true);

    const other = parseDwsNdjsonLine(
      JSON.stringify({
        message_id: 'msg_in_1',
        conversation_id: 'cid_dm_1',
        sender: '同事',
        sender_id: 'staff_008',
        sender_open_dingtalk_id: 'Dother123456',
        content: '在吗'
      }),
      'direct'
    );
    assert.ok(other);
    assert.equal(
      isSelfSentEvent(other, { userId: 'staff_007', openDingTalkId: 'Dself123456', unionId: 'union_007', name: '我' }),
      false
    );
    assert.equal(
      isSelfSentEvent(other, { userId: 'staff_008', name: '同事' }),
      true
    );
    assert.equal(
      isSelfSentEvent(other, { openDingTalkId: 'Dother123456' }),
      true
    );
    assert.equal(
      isSelfSentEvent(
        { ...other, senderOpenDingtalkId: '', senderUserId: undefined, senderUnionId: undefined, senderName: '我' },
        { name: '我' }
      ),
      true
    );
  });

  it('unwraps unflattened object data/payload envelopes preserving outer metadata', () => {
    const parsed = parseDwsNdjsonLine(
      JSON.stringify({
        type: 'im.message.receive',
        event_id: 'evt_outer_99',
        timestamp: 1760000000,
        data: {
          conversation_id: 'cid_env',
          message_id: 'msg_env_1',
          sender: '赵六',
          sender_open_dingtalk_id: 'od_zl',
          content: '测试未展平对象事件'
        }
      }),
      'group'
    );
    assert.ok(parsed);
    assert.equal(parsed.eventId, 'evt_outer_99');
    assert.equal(parsed.conversationId, 'cid_env');
    assert.equal(parsed.messageId, 'msg_env_1');
    assert.equal(parsed.senderName, '赵六');
    assert.equal(parsed.content, '测试未展平对象事件');
    assert.equal(parsed.timestamp, 1760000000 * 1000);
  });

  it('detects direct, quoted, and forwarded images while ignoring non-image files', () => {
    // Bare image-only message
    const bare = parseDwsNdjsonLine(
      JSON.stringify({
        message_id: 'msg_img_only',
        conversation_id: 'cid_1',
        sender: '小明',
        sender_open_dingtalk_id: 'od_xm',
        msg_type: 'picture',
        content: ''
      }),
      'direct'
    );
    assert.ok(bare);
    assert.equal(bare.hasImage, true);
    assert.equal(bare.content, '[图片]');

    // Direct resource_refs with ready download.arguments + non-image pdf/zip ignored
    const rich = parseDwsNdjsonLine(
      JSON.stringify({
        message_id: 'msg_outer',
        conversation_id: 'cid_outer',
        sender: '小李',
        sender_open_dingtalk_id: 'od_xl',
        content: '看下截图',
        resource_refs: [
          {
            type: 'mediaId',
            resource_id: 'med_1',
            file_name: 'error.png',
            download: { ready: true, arguments: ['chat', '+messages-resource-download', '--type', 'mediaId', '--resource-id', 'med_1'] }
          },
          { type: 'fileId', resource_id: 'file_pdf', file_name: 'spec.pdf', mime_type: 'application/pdf' },
          { type: 'fileId', resource_id: 'file_zip', file_name: 'logs.zip', mime_type: 'application/zip' }
        ],
        quoted_message: {
          message_id: 'msg_quoted',
          conversation_id: 'cid_quoted',
          sender: '老王',
          content: '[图片]',
          media_id: 'med_q'
        },
        forward_messages: [
          {
            message_id: 'msg_inner_fw',
            conversation_id: 'cid_inner_fw',
            sender: '小张',
            content: '转发截图',
            images: [{ media_id: 'med_fw', file_name: 'stack.jpg' }]
          }
        ]
      }),
      'group'
    );
    assert.ok(rich);
    assert.equal(rich.hasImage, true);
    assert.equal(rich.imageRefs?.length, 3);

    const directRef = rich.imageRefs![0];
    assert.equal(directRef.resourceId, 'med_1');
    assert.deepEqual(directRef.downloadArgs, ['chat', '+messages-resource-download', '--type', 'mediaId', '--resource-id', 'med_1']);

    // Quoted image retains quoted message's own IDs
    const quotedRef = rich.imageRefs![1];
    assert.equal(quotedRef.source, 'quoted');
    assert.equal(quotedRef.messageId, 'msg_quoted');
    assert.equal(quotedRef.conversationId, 'cid_quoted');

    // Forwarded image binds download identity to outermost readable message!
    const fwRef = rich.imageRefs![2];
    assert.equal(fwRef.source, 'forwarded');
    assert.equal(fwRef.messageId, 'msg_outer');
    assert.equal(fwRef.conversationId, 'cid_outer');

    assert.deepEqual(buildDwsResourceDownloadArgs(directRef, './batch_1/a.png', 'corp_x'), [
      '--profile', 'corp_x',
      'chat', '+messages-resource-download', '--type', 'mediaId', '--resource-id', 'med_1',
      '--output', './batch_1/a.png'
    ]);
    assert.deepEqual(buildDwsMgetDownloadArgs('cid_outer', ['msg_outer', 'msg_2'], './batch_1', 'corp_x'), [
      '--profile', 'corp_x',
      'chat', '+messages-mget', '--msg-ids', 'msg_outer,msg_2',
      '--download-resources', '--output-dir', './batch_1', '-f', 'json'
    ]);
  });
});
