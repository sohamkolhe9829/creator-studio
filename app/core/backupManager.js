/**
 * Backup & Verification Manager.
 * Supports Full, Incremental, Selected, Filter-based, Project, Camera Footage backups,
 * source/destination comparison, streaming checksum verification, manifests, and safe one-way sync.
 */

import { joinRelativePath } from './security.js';
import { evaluateFilterGroup } from './filterEngine.js';

/**
 * Compare source files against destination files.
 * Categorizes into: missing (in src only), changed (size or mtime/hash mismatch),
 * unchanged, and destinationOnly (in dst only).
 */
export async function compareBackupSets({
  sourceFiles,
  destFiles,
  verifyChecksums = false,
  srcAdapter = null,
  dstAdapter = null,
  srcRootId = null,
  dstRootId = null,
  destBasePath = '',
}) {
  const destMap = new Map();
  for (const df of destFiles) {
    if (df.isDirectory) continue;
    // Strip destBasePath prefix for relative comparison
    let rel = df.relativePath;
    if (destBasePath) {
      const prefix = destBasePath.replace(/\/+$/, '') + '/';
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
    }
    destMap.set(rel, df);
  }

  const missing = [];
  const changed = [];
  const unchanged = [];
  const seenInSrc = new Set();

  for (const sf of sourceFiles) {
    if (sf.isDirectory) continue;
    const rel = sf.relativePath;
    seenInSrc.add(rel);
    const df = destMap.get(rel);

    if (!df) {
      missing.push(sf);
      continue;
    }

    if (sf.size !== df.size) {
      changed.push({ source: sf, destination: df, reason: 'size_mismatch' });
      continue;
    }

    if (verifyChecksums && srcAdapter && dstAdapter) {
      const srcHash = await srcAdapter.computeHash(srcRootId, sf.relativePath, { mode: 'full' });
      const dstHash = await dstAdapter.computeHash(dstRootId, df.relativePath, { mode: 'full' });
      if (srcHash !== dstHash) {
        changed.push({ source: sf, destination: df, reason: 'checksum_mismatch', srcHash, dstHash });
        continue;
      }
    } else if (sf.modifiedAt && df.modifiedAt && sf.modifiedAt > df.modifiedAt + 2000) {
      changed.push({ source: sf, destination: df, reason: 'newer_source' });
      continue;
    }

    unchanged.push({ source: sf, destination: df });
  }

  const destinationOnly = [];
  for (const [rel, df] of destMap.entries()) {
    if (!seenInSrc.has(rel)) {
      destinationOnly.push(df);
    }
  }

  return {
    missing,
    changed,
    unchanged,
    destinationOnly,
    summary: {
      sourceTotal: sourceFiles.filter((f) => !f.isDirectory).length,
      missingCount: missing.length,
      changedCount: changed.length,
      unchangedCount: unchanged.length,
      destinationOnlyCount: destinationOnly.length,
      bytesToTransfer: [...missing, ...changed.map((c) => c.source)].reduce((s, f) => s + (f.size || 0), 0),
    },
  };
}

/**
 * Plan and optionally execute a backup with verification & manifest generation.
 */
export async function executeBackup({
  mode = 'incremental', // 'full' | 'incremental' | 'selected' | 'filter' | 'project' | 'camera'
  sourceFiles,
  destFiles = [],
  srcAdapter,
  dstAdapter,
  srcRootId,
  dstRootId,
  destBasePath = '',
  filterGroup = null,
  verifyChecksums = true,
  mirrorDelete = false,
  mirrorConfirmed = false,
  dryRun = false,
  onProgress = null,
}) {
  if (mirrorDelete && !dryRun && !mirrorConfirmed) {
    throw new Error('Mirror deletion requires an explicit dry run and user confirmation.');
  }

  let selectedSource = sourceFiles.filter((f) => !f.isDirectory);
  if (mode === 'filter' && filterGroup) {
    selectedSource = selectedSource.filter((f) => evaluateFilterGroup(f, filterGroup));
  } else if (mode === 'camera') {
    selectedSource = selectedSource.filter((f) =>
      f.category === 'video' || f.category === 'image' || f.category === 'audio' ||
      ['lrf', 'srt', 'thm', 'dng', 'xmp'].includes((f.extension || '').toLowerCase())
    );
  }

  const comparison = await compareBackupSets({
    sourceFiles: selectedSource,
    destFiles,
    verifyChecksums: false, // fast pre-compare; full checksum after copy
    srcAdapter,
    dstAdapter,
    srcRootId,
    dstRootId,
    destBasePath,
  });

  const toCopy = mode === 'full'
    ? selectedSource
    : [...comparison.missing, ...comparison.changed.map((c) => c.source)];

  const toDelete = mirrorDelete ? comparison.destinationOnly : [];

  if (dryRun) {
    return {
      dryRun: true,
      mode,
      comparison,
      plannedCopies: toCopy.map((f) => ({
        srcPath: f.relativePath,
        destPath: joinRelativePath(destBasePath, f.relativePath),
        size: f.size || 0,
      })),
      plannedDeletes: toDelete.map((f) => f.relativePath),
    };
  }

  const copied = [];
  const verified = [];
  const failed = [];
  const deleted = [];

  for (let i = 0; i < toCopy.length; i++) {
    const sf = toCopy[i];
    const destPath = joinRelativePath(destBasePath, sf.relativePath);
    try {
      await srcAdapter.copyFile(srcRootId, sf.relativePath, dstRootId, destPath, {
        overwrite: true,
        targetAdapter: dstAdapter,
      });
      copied.push({ srcPath: sf.relativePath, destPath, size: sf.size || 0 });

      if (verifyChecksums) {
        const srcHash = await srcAdapter.computeHash(srcRootId, sf.relativePath, { mode: 'full' });
        const dstHash = await dstAdapter.computeHash(dstRootId, destPath, { mode: 'full' });
        if (srcHash !== dstHash) {
          throw new Error(`Checksum mismatch after copy (${srcHash} !== ${dstHash})`);
        }
        verified.push({ path: destPath, sha256: dstHash });
      }
    } catch (err) {
      failed.push({ srcPath: sf.relativePath, destPath, error: err.message });
    }
    if (onProgress) {
      onProgress({ current: i + 1, total: toCopy.length, file: sf.relativePath });
    }
  }

  if (mirrorDelete && mirrorConfirmed) {
    for (const df of toDelete) {
      try {
        await dstAdapter.deleteEntry(dstRootId, df.relativePath, { recursive: false });
        deleted.push(df.relativePath);
      } catch (err) {
        failed.push({ srcPath: df.relativePath, error: err.message });
      }
    }
  }

  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    mode,
    srcRootId,
    dstRootId,
    destBasePath,
    verifyChecksums,
    stats: {
      totalConsidered: selectedSource.length,
      copiedCount: copied.length,
      verifiedCount: verified.length,
      skippedUnchanged: mode === 'full' ? 0 : comparison.unchanged.length,
      deletedCount: deleted.length,
      failedCount: failed.length,
    },
    verified,
    failed,
  };

  return {
    dryRun: false,
    manifest,
    copied,
    deleted,
    failed,
  };
}
