import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  resolveSafeKeyPath,
  resolveSafeStorageRoot,
  resolveSafeZoneBase,
} from '@/modules/documents/document-storage';
import { ImportStorageError } from './import-types';

const READ_OPEN_FLAGS =
  process.platform !== 'win32' && typeof fs.constants.O_NOFOLLOW === 'number'
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : fs.constants.O_RDONLY;

export interface ImportStorageZones {
  storageRoot: string;
  importsRoot: string;
  tmpDir: string;
  stagedDir: string;
}

export function resolveImportStorageZones(overrideRoot?: string): ImportStorageZones {
  try {
    const storageRoot = resolveSafeStorageRoot(overrideRoot);
    const importsRoot = resolveSafeZoneBase(path.resolve(storageRoot, 'imports'), storageRoot);
    const tmpDir = resolveSafeZoneBase(path.resolve(importsRoot, 'tmp'), storageRoot);
    const stagedDir = resolveSafeZoneBase(path.resolve(importsRoot, 'staged'), storageRoot);
    return {
      storageRoot,
      importsRoot,
      tmpDir,
      stagedDir,
    };
  } catch (err) {
    throw new ImportStorageError(
      err instanceof Error ? err.message : 'تعذر تهيئة مسار التخزين الخاص لملفات الاستيراد.'
    );
  }
}

export function buildServerImportStorageKey(batchId: string, now: Date = new Date()): string {
  const safeId = batchId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    throw new ImportStorageError('معرف دفعة الاستيراد غير صالح لبناء مفتاح التخزين.');
  }
  const yyyy = String(now.getUTCFullYear()).padStart(4, '0');
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const uniqueSuffix = crypto.randomUUID();
  return `i/${yyyy}/${mm}/${safeId}-${uniqueSuffix}.csv`;
}

export interface WriteImportStagingResult {
  stagingStorageKey: string;
  sizeBytes: number;
  sha256: string;
}

export async function writeImportStagingAtomically(params: {
  batchId: string;
  bytes: Buffer;
  overrideRoot?: string;
  now?: Date;
}): Promise<WriteImportStagingResult> {
  if (!Buffer.isBuffer(params.bytes) || params.bytes.length === 0) {
    throw new ImportStorageError('محتوى ملف الاستيراد فارغ ولا يمكن حفظه.');
  }

  const zones = resolveImportStorageZones(params.overrideRoot);
  const stagingStorageKey = buildServerImportStorageKey(params.batchId, params.now);

  let targetPath: string;
  try {
    targetPath = resolveSafeKeyPath(zones.stagedDir, stagingStorageKey, zones.storageRoot);
  } catch (err) {
    throw new ImportStorageError(
      err instanceof Error ? err.message : 'مفتاح تخزين ملف الاستيراد غير آمن.'
    );
  }

  await fsp.mkdir(zones.tmpDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fsp.chmod(zones.storageRoot, 0o700).catch(() => {});
    await fsp.chmod(zones.tmpDir, 0o700).catch(() => {});
    await fsp.chmod(path.dirname(targetPath), 0o700).catch(() => {});
  }

  const partName = `${params.batchId.replace(/[^a-zA-Z0-9_-]/g, '')}-${crypto.randomUUID()}.part`;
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
        throw new ImportStorageError('فشلت كتابة ملف الاستيراد المؤقت بالكامل.');
      }
      offset += bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;

    try {
      await fsp.link(partPath, targetPath);
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
        await fsp.rename(partPath, targetPath);
      } else {
        throw linkErr;
      }
    }
    promoted = true;
    await fsp.chmod(targetPath, 0o600).catch(() => {});
    return {
      stagingStorageKey,
      sizeBytes,
      sha256,
    };
  } catch (err) {
    if (!promoted && (err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
      await fsp.unlink(targetPath).catch(() => {});
    }
    if (err instanceof ImportStorageError) {
      throw err;
    }
    throw new ImportStorageError('تعذر حفظ ملف الاستيراد في التخزين الخاص.');
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fsp.unlink(partPath).catch(() => {});
  }
}

export async function verifyImportStagingExists(
  stagingStorageKey: string,
  overrideRoot?: string
): Promise<boolean> {
  const zones = resolveImportStorageZones(overrideRoot);
  let targetPath: string;
  try {
    targetPath = resolveSafeKeyPath(zones.stagedDir, stagingStorageKey, zones.storageRoot);
  } catch (err) {
    throw new ImportStorageError(
      err instanceof Error ? err.message : 'مفتاح تخزين ملف الاستيراد غير آمن.'
    );
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(targetPath, READ_OPEN_FLAGS);
    const stat = fs.fstatSync(fd);
    return stat.isFile() && stat.size > 0;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return false;
    throw new ImportStorageError('تعذر التحقق من وجود ملف الاستيراد المؤقت.');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export async function deleteImportStagingIfExists(
  stagingStorageKey: string,
  overrideRoot?: string,
  expectedBatchId?: string,
  unlinkImpl?: (filePath: string) => Promise<void>
): Promise<'DELETED' | 'NOT_FOUND'> {
  const zones = resolveImportStorageZones(overrideRoot);
  let targetPath: string;
  try {
    targetPath = resolveSafeKeyPath(zones.stagedDir, stagingStorageKey, zones.storageRoot);
  } catch {
    throw new ImportStorageError('مفتاح تخزين ملف الاستيراد غير آمن.');
  }

  if (expectedBatchId !== undefined) {
    const safeBatchId = expectedBatchId.replace(/[^a-zA-Z0-9_-]/g, '');
    const baseName = path.basename(targetPath);
    if (!safeBatchId || !baseName.startsWith(`${safeBatchId}-`)) {
      throw new ImportStorageError('مفتاح تخزين ملف الاستيراد لا يطابق معرف الدفعة.');
    }
  }

  const doUnlink = unlinkImpl ?? ((p: string) => fsp.unlink(p));
  try {
    await doUnlink(targetPath);
    return 'DELETED';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'NOT_FOUND';
    }
    throw new ImportStorageError('تعذر حذف ملف الاستيراد المنتهي.');
  }
}

export async function sweepStaleImportTempFiles(
  maxAgeMs = 60 * 60 * 1000,
  overrideRoot?: string,
  nowMs = Date.now()
): Promise<number> {
  const zones = resolveImportStorageZones(overrideRoot);
  let entries: string[];
  try {
    entries = await fsp.readdir(zones.tmpDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw new ImportStorageError('تعذر فحص مجلد ملفات الاستيراد المؤقتة.');
  }

  let deleted = 0;
  for (const name of entries) {
    if (!name.endsWith('.part')) continue;
    try {
      const filePath = resolveSafeKeyPath(zones.tmpDir, name, zones.storageRoot);
      const stat = await fsp.lstat(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (nowMs - stat.mtimeMs >= maxAgeMs) {
        await fsp.unlink(filePath);
        deleted++;
      }
    } catch {
      // Best-effort sweep
    }
  }
  return deleted;
}