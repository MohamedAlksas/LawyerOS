import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  resolveSafeKeyPath,
  resolveSafeStorageRoot,
  resolveSafeZoneBase,
} from '@/modules/documents/document-storage';
import { ExportStorageError } from './export-types';

const READ_OPEN_FLAGS =
  process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

export interface ExportStorageZones {
  storageRoot: string;
  exportsRoot: string;
  tmpDir: string;
  readyDir: string;
}

export function resolveExportStorageZones(overrideRoot?: string): ExportStorageZones {
  try {
    const storageRoot = resolveSafeStorageRoot(overrideRoot);
    const exportsRoot = resolveSafeZoneBase(path.resolve(storageRoot, 'exports'), storageRoot);
    const tmpDir = resolveSafeZoneBase(path.resolve(exportsRoot, 'tmp'), storageRoot);
    const readyDir = resolveSafeZoneBase(path.resolve(exportsRoot, 'ready'), storageRoot);
    return {
      storageRoot,
      exportsRoot,
      tmpDir,
      readyDir,
    };
  } catch (err) {
    throw new ExportStorageError(
      err instanceof Error ? err.message : 'تعذر تهيئة مسار تخزين ملفات التصدير الخاص.'
    );
  }
}

export function buildServerExportStorageKey(
  exportJobId: string,
  ext: 'pdf' | 'csv' | 'zip',
  now: Date = new Date()
): string {
  const safeId = exportJobId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    throw new ExportStorageError('معرف طلب التصدير غير صالح لبناء مفتاح التخزين.');
  }
  const yyyy = String(now.getUTCFullYear()).padStart(4, '0');
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const uniqueSuffix = crypto.randomUUID();
  return `e/${yyyy}/${mm}/${safeId}-${uniqueSuffix}.${ext}`;
}

export interface WriteExportArtifactResult {
  storageKey: string;
  sizeBytes: number;
  sha256: string;
}

/**
 * Atomically writes an export artifact into `<storageRoot>/exports/ready/<key>`
 * using `<storageRoot>/exports/tmp/<uuid>.part` (`O_CREAT | O_EXCL` mode 0o600),
 * `sync()`, `close()`, `link`/`rename`, and `.part` cleanup.
 */
export async function writeExportArtifactAtomically(params: {
  exportJobId: string;
  ext: 'pdf' | 'csv' | 'zip';
  bytes: Buffer;
  overrideRoot?: string;
  now?: Date;
}): Promise<WriteExportArtifactResult> {
  if (!Buffer.isBuffer(params.bytes) || params.bytes.length === 0) {
    throw new ExportStorageError('محتوى ملف التصدير فارغ ولا يمكن حفظه.');
  }

  const zones = resolveExportStorageZones(params.overrideRoot);
  const storageKey = buildServerExportStorageKey(params.exportJobId, params.ext, params.now);

  let targetPath: string;
  try {
    targetPath = resolveSafeKeyPath(zones.readyDir, storageKey, zones.storageRoot);
  } catch (err) {
    throw new ExportStorageError(
      err instanceof Error ? err.message : 'مفتاح تخزين ملف التصدير غير آمن.'
    );
  }

  await fsp.mkdir(zones.tmpDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fsp.chmod(zones.storageRoot, 0o700).catch(() => {});
    await fsp.chmod(zones.tmpDir, 0o700).catch(() => {});
    await fsp.chmod(path.dirname(targetPath), 0o700).catch(() => {});
  }

  const partName = `${params.exportJobId.replace(/[^a-zA-Z0-9_-]/g, '')}-${crypto.randomUUID()}.part`;
  const partPath = resolveSafeKeyPath(zones.tmpDir, partName, zones.storageRoot);

  const sha256 = crypto.createHash('sha256').update(params.bytes).digest('hex');
  const sizeBytes = params.bytes.length;

  let handle: fsp.FileHandle | null = null;
  let promoted = false;
  try {
    handle = await fsp.open(partPath, 'wx', 0o600);
    let offset = 0;
    while (offset < params.bytes.length) {
      const { bytesWritten } = await handle.write(
        params.bytes,
        offset,
        params.bytes.length - offset
      );
      if (bytesWritten <= 0) {
        throw new ExportStorageError('فشلت كتابة ملف التصدير بالكامل.');
      }
      offset += bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;

    try {
      await fsp.link(partPath, targetPath);
      promoted = true;
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
        await fsp.rename(partPath, targetPath);
        promoted = true;
      } else {
        throw linkErr;
      }
    }

    if (promoted) {
      await fsp.unlink(partPath).catch(() => {});
      if (process.platform !== 'win32') {
        await fsp.chmod(targetPath, 0o600).catch(() => {});
      }
    }

    return {
      storageKey,
      sizeBytes,
      sha256,
    };
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fsp.unlink(partPath).catch(() => {});
    if (promoted) {
      await fsp.unlink(targetPath).catch(() => {});
    }
    if (err instanceof ExportStorageError) {
      throw err;
    }
    throw new ExportStorageError('تعذر حفظ ملف التصدير في منطقة التخزين الخاصة.');
  }
}

async function openSafeExportHandle(params: {
  storageKey: string;
  expectedSizeBytes?: number | null;
  overrideRoot?: string;
}): Promise<{ handle: fsp.FileHandle; sizeBytes: number }> {
  const zones = resolveExportStorageZones(params.overrideRoot);
  let targetPath: string;
  try {
    targetPath = resolveSafeKeyPath(zones.readyDir, params.storageKey, zones.storageRoot);
  } catch (err) {
    throw new ExportStorageError(
      err instanceof Error ? err.message : 'مفتاح تخزين ملف التصدير غير صالح.'
    );
  }

  let handle: fsp.FileHandle | null = null;
  try {
    const lstat = await fsp.lstat(targetPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new ExportStorageError('ملف التصدير غير صالح.');
    }
    handle = await fsp.open(targetPath, READ_OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) {
      throw new ExportStorageError('ملف التصدير غير موجود أو غير صالح.');
    }
    if (lstat.dev !== stat.dev || lstat.ino !== stat.ino) {
      throw new ExportStorageError('تغيّر ملف التصدير أثناء الفتح.');
    }
    if (
      typeof params.expectedSizeBytes === 'number' &&
      stat.size !== params.expectedSizeBytes
    ) {
      throw new ExportStorageError('حجم ملف التصدير لا يطابق الحجم المسجل.');
    }
    return { handle, sizeBytes: stat.size };
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (err instanceof ExportStorageError) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      throw new ExportStorageError('ملف التصدير غير موجود في التخزين الخاص.');
    }
    throw new ExportStorageError('ملف التصدير غير متاح في التخزين الخاص.');
  }
}

export async function openExportArtifactStream(params: {
  storageKey: string;
  expectedSizeBytes?: number | null;
  overrideRoot?: string;
}): Promise<{ stream: fs.ReadStream; sizeBytes: number; close: () => Promise<void> }> {
  const { handle, sizeBytes } = await openSafeExportHandle(params);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => {});
  };
  const stream = handle.createReadStream({ autoClose: true });
  stream.once('close', () => {
    closed = true;
  });
  return { stream, sizeBytes, close };
}

export async function readExportArtifactBytes(params: {
  storageKey: string;
  expectedSizeBytes?: number | null;
  overrideRoot?: string;
}): Promise<Buffer> {
  const { handle, sizeBytes } = await openSafeExportHandle(params);
  try {
    const buf = Buffer.allocUnsafe(sizeBytes);
    let offset = 0;
    while (offset < sizeBytes) {
      const { bytesRead } = await handle.read(buf, offset, sizeBytes - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== sizeBytes) {
      throw new ExportStorageError('تعذر قراءة ملف التصدير بالكامل.');
    }
    return buf;
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function deleteExportArtifactIfExists(params: {
  storageKey: string;
  overrideRoot?: string;
}): Promise<boolean> {
  const zones = resolveExportStorageZones(params.overrideRoot);
  let targetPath: string;
  try {
    targetPath = resolveSafeKeyPath(zones.readyDir, params.storageKey, zones.storageRoot);
  } catch {
    return false;
  }

  try {
    await fsp.unlink(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw new ExportStorageError('تعذر حذف ملف التصدير منتهي الصلاحية.');
  }
}

export interface ReadyExportArtifactInfo {
  storageKey: string;
  mtimeMs: number;
  sizeBytes: number;
}

export async function listReadyExportArtifacts(
  overrideRoot?: string
): Promise<ReadyExportArtifactInfo[]> {
  const zones = resolveExportStorageZones(overrideRoot);
  const results: ReadyExportArtifactInfo[] = [];

  async function walk(dirPath: string, relPrefix: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.resolve(dirPath, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.lstat(fullPath);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            results.push({
              storageKey: relPath.replace(/\\/g, '/'),
              mtimeMs: stat.mtimeMs,
              sizeBytes: stat.size,
            });
          }
        } catch {
          // Skip concurrently removed file
        }
      }
    }
  }

  await walk(zones.readyDir, '');
  return results;
}

export async function sweepStaleExportTempFiles(params?: {
  olderThanMs?: number;
  overrideRoot?: string;
  now?: Date;
}): Promise<number> {
  const olderThanMs = params?.olderThanMs ?? 60 * 60 * 1000;
  const nowMs = (params?.now ?? new Date()).getTime();
  const zones = resolveExportStorageZones(params?.overrideRoot);

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(zones.tmpDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw err;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.part')) continue;
    try {
      const filePath = resolveSafeKeyPath(zones.tmpDir, entry.name, zones.storageRoot);
      const stat = await fsp.lstat(filePath);
      if (stat.isFile() && nowMs - stat.mtimeMs >= olderThanMs) {
        await fsp.unlink(filePath);
        removed++;
      }
    } catch {
      // Skip unsafe or concurrently removed temp file
    }
  }
  return removed;
}