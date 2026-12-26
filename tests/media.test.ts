import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DwsMediaDownloader } from '../src/dws/media.ts';
import type { MessageBatch } from '../src/types.ts';

function mkBatchWithRefs(batchId: string, refs: NonNullable<MessageBatch['messages'][0]['imageRefs']>): MessageBatch {
  const now = Date.now();
  return {
    batchId,
    scope: 'group',
    conversationId: 'cid_grp',
    senderName: '测试',
    senderOpenDingtalkId: 'od_1',
    anchorMessageId: 'm_1',
    messages: [
      {
        eventId: 'e_1',
        scope: 'group',
        conversationId: 'cid_grp',
        senderName: '测试',
        senderOpenDingtalkId: 'od_1',
        messageId: 'm_1',
        content: '看截图报错',
        timestamp: now,
        hasImage: true,
        imageRefs: refs
      }
    ],
    combinedText: '看截图报错',
    contextMessages: [],
    images: [],
    imageErrors: [],
    startedAt: now,
    flushedAt: now
  };
}

describe('DwsMediaDownloader', () => {
  it('downloads via relative --output and never rewrites fileId RESOURCE_NOT_FOUND to mediaId', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oneinone-media-test-'));
    const calls: Array<{ args: string[]; cwd?: string }> = [];
    try {
      const downloader = new DwsMediaDownloader({
        mediaRootDir: root,
        execFileFn: async (_cmd, args, _timeout, cwd) => {
          calls.push({ args, cwd });
          if (args.includes('+messages-resource-download')) {
            const typeIdx = args.indexOf('--type');
            const outIdx = args.indexOf('--output');
            const relOut = args[outIdx + 1];
            assert.ok(relOut.startsWith('./batch_'), 'must pass relative output path inside mediaRootDir');
            assert.equal(cwd, root);
            if (args[typeIdx + 1] === 'fileId') {
              throw new Error('RESOURCE_NOT_FOUND');
            }
            const target = resolve(cwd!, relOut);
            writeFileSync(target, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
            return { stdout: JSON.stringify({ savedPath: relOut }), stderr: '' };
          }
          if (args.includes('+messages-mget')) {
            const outIdx = args.indexOf('--output-dir');
            const relDir = args[outIdx + 1];
            const fallbackFile = resolve(cwd!, relDir, 'fallback_shot.png');
            writeFileSync(fallbackFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
            return { stdout: JSON.stringify({ files: [{ path: `${relDir}/fallback_shot.png` }] }), stderr: '' };
          }
          return { stdout: '{}', stderr: '' };
        }
      });

      const batch = mkBatchWithRefs('b1', [
        { resourceType: 'mediaId', resourceId: 'med_ok', messageId: 'm_1', conversationId: 'cid_grp', source: 'direct', fileName: 'err.png' },
        { resourceType: 'fileId', resourceId: 'file_missing', messageId: 'm_2', conversationId: 'cid_grp', source: 'direct', fileName: 'shot2.png' }
      ]);

      const res = await downloader.downloadBatchImages(batch, { dwsPath: 'dws', profile: '', maxImages: 6 });
      assert.equal(res.images.length, 2);
      assert.equal(res.errors.length, 0);

      // Ensure file_missing was NEVER retried with --type mediaId
      const badRetry = calls.some(
        c => c.args.includes('file_missing') && c.args.includes('mediaId')
      );
      assert.equal(badRetry, false, 'fileId RESOURCE_NOT_FOUND must never be rewritten as mediaId');
      const mgetCall = calls.find(c => c.args.includes('+messages-mget'));
      assert.ok(mgetCall, 'should fall back to +messages-mget');
      assert.equal(mgetCall.args.includes('--group'), false, '+messages-mget must not pass --group');
      assert.equal(mgetCall.args.includes('--msg-ids'), true, '+messages-mget must pass --msg-ids');
      assert.equal(mgetCall.args[mgetCall.args.indexOf('--msg-ids') + 1], 'm_2');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces maxImages limit and cleans up expired batch directories older than 24h', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oneinone-media-cap-'));
    try {
      const downloader = new DwsMediaDownloader({
        mediaRootDir: root,
        execFileFn: async (_cmd, args, _timeout, cwd) => {
          const outIdx = args.indexOf('--output');
          const relOut = args[outIdx + 1];
          writeFileSync(resolve(cwd!, relOut), Buffer.from([1, 2, 3, 4]));
          return { stdout: JSON.stringify({ savedPath: relOut }), stderr: '' };
        }
      });

      const refs = Array.from({ length: 8 }, (_, i) => ({
        resourceType: 'mediaId' as const,
        resourceId: `med_${i}`,
        messageId: `m_${i}`,
        conversationId: 'cid_grp',
        source: 'direct' as const,
        fileName: `s${i}.png`
      }));

      const res = await downloader.downloadBatchImages(mkBatchWithRefs('cap', refs), {
        dwsPath: 'dws',
        profile: '',
        maxImages: 6
      });
      assert.equal(res.images.length, 6);
      assert.equal(res.errors.length, 1);

      // Create an expired batch dir (25h old) and confirm only expired dir is deleted
      const oldDir = join(root, 'batch_expired');
      mkdirSync(oldDir, { recursive: true });
      const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
      utimesSync(oldDir, oldTime, oldTime);

      const removed = await downloader.cleanupExpired(24 * 60 * 60 * 1000);
      assert.equal(removed, 1);
      assert.equal(existsSync(oldDir), false);
      assert.equal(existsSync(join(root, 'batch_cap')), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
