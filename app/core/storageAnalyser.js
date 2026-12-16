/**
 * Storage Analyser Engine.
 * Computes storage usage, largest files/directories, file type & media distributions,
 * duplicate waste, empty folders, old/recent files, breakdown by year & camera, and treemap layout.
 */

export function analyseStorage({ items, storageInfo = null, duplicateResult = null, now = Date.now() }) {
  const files = items.filter((i) => !i.isDirectory);
  const folders = items.filter((i) => i.isDirectory);

  let usedBytes = 0;
  const byCategory = new Map();
  const byExtension = new Map();
  const byYear = new Map();
  const byCamera = new Map();
  const dirSizes = new Map();
  const nonEmptyDirs = new Set();

  const THIRTY_DAYS = 30 * 86400000;
  const ONE_YEAR = 365 * 86400000;
  const recentFiles = [];
  const oldFiles = [];

  for (const f of files) {
    const sz = f.size || 0;
    usedBytes += sz;

    const cat = f.category || 'other';
    if (!byCategory.has(cat)) byCategory.set(cat, { category: cat, count: 0, bytes: 0 });
    const cRec = byCategory.get(cat);
    cRec.count++;
    cRec.bytes += sz;

    const ext = f.extension ? `.${f.extension.toLowerCase()}` : '(none)';
    if (!byExtension.has(ext)) byExtension.set(ext, { extension: ext, count: 0, bytes: 0 });
    const eRec = byExtension.get(ext);
    eRec.count++;
    eRec.bytes += sz;

    const ts = f.metadata?.capturedAt ?? f.modifiedAt ?? f.createdAt;
    const yr = ts ? String(new Date(ts).getFullYear()) : 'Unknown';
    if (!byYear.has(yr)) byYear.set(yr, { year: yr, count: 0, bytes: 0 });
    const yRec = byYear.get(yr);
    yRec.count++;
    yRec.bytes += sz;

    const cam = [f.metadata?.cameraMake, f.metadata?.cameraModel].filter(Boolean).join(' ')
      || f.metadata?.cameraSource
      || 'Unknown';
    if (!byCamera.has(cam)) byCamera.set(cam, { camera: cam, count: 0, bytes: 0 });
    const camRec = byCamera.get(cam);
    camRec.count++;
    camRec.bytes += sz;

    // Accumulate size into all ancestor directories
    const parent = f.parentPath || '';
    if (parent) {
      nonEmptyDirs.add(parent);
      const parts = parent.split('/');
      let cur = '';
      for (const p of parts) {
        cur = cur ? `${cur}/${p}` : p;
        nonEmptyDirs.add(cur);
        if (!dirSizes.has(cur)) dirSizes.set(cur, { path: cur, count: 0, bytes: 0 });
        const dRec = dirSizes.get(cur);
        dRec.count++;
        dRec.bytes += sz;
      }
    } else {
      if (!dirSizes.has('/')) dirSizes.set('/', { path: '/', count: 0, bytes: 0 });
      const rootRec = dirSizes.get('/');
      rootRec.count++;
      rootRec.bytes += sz;
    }

    if (f.modifiedAt) {
      if (now - f.modifiedAt <= THIRTY_DAYS) recentFiles.push(f);
      if (now - f.modifiedAt >= ONE_YEAR) oldFiles.push(f);
    }
  }

  const largestFiles = [...files]
    .sort((a, b) => (b.size || 0) - (a.size || 0))
    .slice(0, 50);

  const largestDirectories = [...dirSizes.values()]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 50);

  const emptyFolders = folders.filter((d) => !nonEmptyDirs.has(d.relativePath));

  return {
    storage: {
      totalBytes: storageInfo?.totalBytes ?? null,
      usedBytes: storageInfo?.usedBytes ?? usedBytes,
      availableBytes: storageInfo?.availableBytes ?? null,
      scannedBytes: usedBytes,
    },
    counts: {
      files: files.length,
      folders: folders.length,
      emptyFolders: emptyFolders.length,
    },
    largestFiles,
    largestDirectories,
    emptyFolders,
    recentFiles: recentFiles.sort((a, b) => (b.modifiedAt || 0) - (a.modifiedAt || 0)).slice(0, 50),
    oldFiles: oldFiles.sort((a, b) => (a.modifiedAt || 0) - (b.modifiedAt || 0)).slice(0, 50),
    byCategory: [...byCategory.values()].sort((a, b) => b.bytes - a.bytes),
    byExtension: [...byExtension.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 30),
    byYear: [...byYear.values()].sort((a, b) => b.year.localeCompare(a.year)),
    byCamera: [...byCamera.values()].sort((a, b) => b.bytes - a.bytes),
    duplicateWastedBytes: duplicateResult?.totalWastedBytes ?? 0,
  };
}

/**
 * Compute squarified/sliced treemap rectangles for a list of { name, bytes, path } items.
 */
export function computeTreemapRects(entries, width = 800, height = 400) {
  const valid = entries.filter((e) => (e.bytes || 0) > 0).sort((a, b) => b.bytes - a.bytes);
  const total = valid.reduce((s, e) => s + e.bytes, 0);
  if (!total || valid.length === 0) return [];

  const rects = [];
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;
  let remaining = total;

  for (const item of valid) {
    const ratio = item.bytes / remaining;
    if (w >= h) {
      const rw = w * ratio;
      rects.push({ ...item, x, y, w: rw, h });
      x += rw;
      w -= rw;
    } else {
      const rh = h * ratio;
      rects.push({ ...item, x, y, w, h: rh });
      y += rh;
      h -= rh;
    }
    remaining -= item.bytes;
    if (remaining <= 0) break;
  }

  return rects;
}
