import { execFile as nodeExecFile } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import type { DownloadedImage, ImageRef, MessageBatch } from '../types.ts';
import type { ExecFileFn } from './client.ts';
import { redactSecrets } from '../core/store.ts';
import { buildDwsMgetDownloadArgs, buildDwsResourceDownloadArgs, isImageCandidate } from './parser.ts';

function defaultExecFile(
  cmd: string,
  args: string[],
  timeoutMs: number,
  cwd?: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveFn, reject) => {
    nodeExecFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, ...(cwd ? { cwd } : {}) },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(redactSecrets(stderr?.trim() || err.message)));
          return;
        }
        resolveFn({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 48) || 'img';
}

function safeFileName(ref: ImageRef, index: number): string {
  const base = ref.fileName ? sanitizeSegment(basename(ref.fileName)) : '';
  if (base && /\.[a-z0-9]{2,5}$/i.test(base)) {
    return `${index + 1}_${base}`;
  }
  const mimeExt =
    ref.mimeType === 'image/jpeg'
      ? '.jpg'
      : ref.mimeType === 'image/webp'
        ? '.webp'
        : ref.mimeType === 'image/gif'
          ? '.gif'
          : '.png';
  return `${index + 1}_shot${mimeExt}`;
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${sep}`);
}

function extractLedgerPaths(stdout: string, mediaRootDir: string): string[] {
  const found: string[] = [];
  const trimmed = stdout.trim();
  if (!trimmed) return found;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return found;
  }

  const walk = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      for (const key of ['savedPath', 'localPath', 'outputPath', 'output_path', 'saved_path', 'local_path', 'path']) {
        const val = obj[key];
        if (typeof val === 'string' && val.trim()) {
          const abs = resolve(mediaRootDir, val.trim());
          found.push(abs);
        }
      }
      for (const v of Object.values(obj)) {
        if (v && typeof v === 'object') walk(v);
      }
    }
  };
  walk(parsed);
  return found;
}

export interface DwsMediaDownloaderOptions {
  execFileFn?: ExecFileFn;
  mediaRootDir?: string;
}

export class DwsMediaDownloader {
  private readonly execFileFn: ExecFileFn;
  private readonly mediaRootDir: string;

  constructor(options?: DwsMediaDownloaderOptions) {
    this.execFileFn = options?.execFileFn ?? defaultExecFile;
    this.mediaRootDir = options?.mediaRootDir ?? join(tmpdir(), 'oneinone-media');
  }

  getRootDir(): string {
    return this.mediaRootDir;
  }

  async downloadBatchImages(
    batch: MessageBatch,
    opts: { dwsPath: string; profile: string; maxImages: number; timeoutMs?: number }
  ): Promise<{ images: DownloadedImage[]; errors: string[] }> {
    const maxImages = Math.max(1, Math.min(12, opts.maxImages || 6));
    const timeoutMs = opts.timeoutMs ?? 20_000;

    // Collect deduplicated image refs + bare image-only message IDs
    const uniqueRefs: ImageRef[] = [];
    const seenRefKeys = new Set<string>();
    const bareMessagesByConv = new Map<string, Set<string>>();

    for (const msg of batch.messages) {
      const refs = msg.imageRefs ?? [];
      if (refs.length > 0) {
        for (const ref of refs) {
          const key = `${ref.resourceType}|${ref.resourceId || ''}|${ref.messageId}|${ref.source}`;
          if (seenRefKeys.has(key)) continue;
          seenRefKeys.add(key);
          uniqueRefs.push(ref);
        }
      } else if (msg.hasImage) {
        const set = bareMessagesByConv.get(msg.conversationId) ?? new Set<string>();
        set.add(msg.messageId);
        bareMessagesByConv.set(msg.conversationId, set);
      }
    }

    if (uniqueRefs.length === 0 && bareMessagesByConv.size === 0) {
      return { images: [], errors: [] };
    }

    mkdirSync(this.mediaRootDir, { recursive: true, mode: 0o700 });
    const safeBatchName = `batch_${sanitizeSegment(batch.batchId)}`;
    const batchDir = join(this.mediaRootDir, safeBatchName);
    mkdirSync(batchDir, { recursive: true, mode: 0o700 });

    const images: DownloadedImage[] = [];
    const seenLocalPaths = new Set<string>();
    const errors: string[] = [];
    const fallbackByConv = new Map<string, Set<string>>(bareMessagesByConv);

    const recordIfValid = (absPath: string, messageId: string, source: ImageRef['source'], fileName?: string) => {
      if (images.length >= maxImages) return;
      if (seenLocalPaths.has(absPath)) return;
      if (!isInsideDir(absPath, batchDir)) return;
      try {
        const lst = lstatSync(absPath);
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size === 0) return;
      } catch {
        return;
      }
      seenLocalPaths.add(absPath);
      images.push({ localPath: absPath, messageId, source, ...(fileName ? { fileName } : {}) });
    };

    const cappedRefs = uniqueRefs.slice(0, maxImages);
    if (uniqueRefs.length > maxImages) {
      errors.push(`消息含 ${uniqueRefs.length} 张图片，已按上限截取前 ${maxImages} 张下载`);
    }

    for (let i = 0; i < cappedRefs.length; i += 1) {
      const ref = cappedRefs[i];
      if (!ref.resourceId && !(ref.downloadArgs && ref.downloadArgs.length > 0)) {
        const set = fallbackByConv.get(ref.conversationId) ?? new Set<string>();
        set.add(ref.messageId);
        fallbackByConv.set(ref.conversationId, set);
        continue;
      }

      const relOutput = `./${safeBatchName}/${safeFileName(ref, i)}`;
      const absOutput = resolve(this.mediaRootDir, relOutput);
      const args = buildDwsResourceDownloadArgs(ref, relOutput, opts.profile);

      try {
        const { stdout } = await this.execFileFn(opts.dwsPath, args, timeoutMs, this.mediaRootDir);
        const ledgerPaths = extractLedgerPaths(stdout, this.mediaRootDir);
        const beforeCount = images.length;
        recordIfValid(absOutput, ref.messageId, ref.source, ref.fileName);
        if (images.length === beforeCount) {
          for (const lp of ledgerPaths) {
            recordIfValid(lp, ref.messageId, ref.source, ref.fileName);
          }
        }
        if (images.length === beforeCount) {
          errors.push(`消息 ${ref.messageId} 图片下载未生成本地文件`);
        }
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        // Critical DWS rule: NEVER rewrite fileId to mediaId on RESOURCE_NOT_FOUND; fall back to +messages-mget
        if (ref.resourceType === 'fileId' && /RESOURCE_NOT_FOUND/i.test(msg)) {
          const set = fallbackByConv.get(ref.conversationId) ?? new Set<string>();
          set.add(ref.messageId);
          fallbackByConv.set(ref.conversationId, set);
        } else {
          errors.push(`消息 ${ref.messageId} 图片下载失败: ${msg}`);
        }
      }
    }

    // Fallback or bare [图片] events: batch download via +messages-mget --download-resources
    const relBatchDir = `./${safeBatchName}`;
    for (const [convId, msgIdSet] of fallbackByConv.entries()) {
      if (images.length >= maxImages) break;
      const msgIds = [...msgIdSet].filter(Boolean);
      if (msgIds.length === 0) continue;
      const args = buildDwsMgetDownloadArgs(convId, msgIds, relBatchDir, opts.profile);
      try {
        const { stdout } = await this.execFileFn(opts.dwsPath, args, timeoutMs, this.mediaRootDir);
        const ledgerPaths = extractLedgerPaths(stdout, this.mediaRootDir);
        for (const lp of ledgerPaths) {
          if (isImageCandidate(basename(lp))) {
            recordIfValid(lp, msgIds[0], 'direct', basename(lp));
          }
        }
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        errors.push(`会话 ${convId} 补查图片失败: ${msg}`);
      }
    }

    // Scan batchDir to catch any newly written image files not explicitly listed in JSON ledger
    if (images.length < maxImages) {
      try {
        const entries = readdirSync(batchDir).sort();
        for (const name of entries) {
          if (images.length >= maxImages) break;
          if (name.startsWith('.')) continue;
          const ext = extname(name).toLowerCase();
          if (!isImageCandidate(name) || !ext) continue;
          recordIfValid(join(batchDir, name), batch.anchorMessageId, 'direct', name);
        }
      } catch {
        // non-fatal
      }
    }

    return { images, errors };
  }

  async cleanupExpired(maxAgeMs: number = 24 * 60 * 60 * 1000): Promise<number> {
    let removed = 0;
    const cutoff = Date.now() - maxAgeMs;
    try {
      const entries = readdirSync(this.mediaRootDir);
      for (const name of entries) {
        if (!name.startsWith('batch_')) continue;
        const full = join(this.mediaRootDir, name);
        try {
          const lst = lstatSync(full);
          if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
          const st = statSync(full);
          if (st.mtimeMs < cutoff) {
            rmSync(full, { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          // skip unreadable entry
        }
      }
    } catch {
      // root dir doesn't exist yet
    }
    return removed;
  }
}
