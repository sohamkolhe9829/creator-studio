/**
 * Duplicate Detection Engine.
 * Supports: name, name_size, size, partial_hash, full_hash, perceptual_hash, metadata.
 * Clearly separates exact duplicates from potential/similar duplicates.
 */

export async function findDuplicates({
  items,
  strategy = 'full_hash', // 'name' | 'name_size' | 'size' | 'partial_hash' | 'full_hash' | 'perceptual_hash' | 'metadata'
  adapter = null,
  onProgress = null,
  signal = null,
}) {
  const files = items.filter((i) => !i.isDirectory);
  const groupsMap = new Map();
  let processed = 0;

  const report = (phase) => {
    if (onProgress) {
      onProgress({ processed, total: files.length, phase });
    }
  };

  if (strategy === 'name') {
    for (const f of files) {
      const key = (f.name || '').toLowerCase();
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(f);
    }
  } else if (strategy === 'name_size') {
    for (const f of files) {
      const key = `${(f.name || '').toLowerCase()}::${f.size ?? -1}`;
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(f);
    }
  } else if (strategy === 'size') {
    for (const f of files) {
      const key = String(f.size ?? -1);
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(f);
    }
  } else if (strategy === 'metadata') {
    for (const f of files) {
      const cap = f.metadata?.capturedAt || '';
      const w = f.metadata?.width || '';
      const h = f.metadata?.height || '';
      const dur = f.metadata?.duration || '';
      if (!cap && !w && !dur) continue;
      const key = `${f.category}::${cap}::${w}x${h}::${dur}`;
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(f);
    }
  } else if (strategy === 'partial_hash' || strategy === 'full_hash') {
    // Pre-group by size to avoid hashing unique-sized files
    const bySize = new Map();
    for (const f of files) {
      const sz = f.size ?? 0;
      if (!bySize.has(sz)) bySize.set(sz, []);
      bySize.get(sz).push(f);
    }

    const candidates = [];
    for (const list of bySize.values()) {
      if (list.length > 1) candidates.push(...list);
    }

    for (const f of candidates) {
      if (signal?.aborted) break;
      let hash = f.hashes?.[strategy];
      if (!hash && adapter) {
        hash = await adapter.computeHash(f.rootId, f.relativePath, {
          mode: strategy === 'partial_hash' ? 'partial' : 'full',
        });
        if (!f.hashes) f.hashes = {};
        f.hashes[strategy] = hash;
      }
      processed++;
      if (processed % 10 === 0) report(`Hashing (${strategy})`);
      if (!hash) continue;
      const key = `${f.size}::${hash}`;
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(f);
    }
  } else if (strategy === 'perceptual_hash') {
    for (const f of files) {
      if (signal?.aborted) break;
      if (f.category !== 'image') continue;
      const phash = f.hashes?.perceptual || (adapter?.computePerceptualHash ? await adapter.computePerceptualHash(f.rootId, f.relativePath) : null);
      processed++;
      if (!phash) continue;
      // Group by exact or 4-char prefix bucket for fast similarity grouping
      const key = String(phash);
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key).push(f);
    }
  }

  report('Finalizing');

  const matchType = strategy === 'full_hash'
    ? 'exact'
    : (strategy === 'perceptual_hash' ? 'similar' : 'potential');

  const groups = [];
  let totalWastedBytes = 0;

  for (const [key, groupFiles] of groupsMap.entries()) {
    if (groupFiles.length < 2) continue;
    const totalSize = groupFiles.reduce((acc, f) => acc + (f.size || 0), 0);
    const maxSingle = Math.max(...groupFiles.map((f) => f.size || 0));
    const wastedBytes = Math.max(0, totalSize - maxSingle);
    totalWastedBytes += wastedBytes;

    groups.push({
      id: key,
      matchType,
      strategy,
      files: groupFiles,
      count: groupFiles.length,
      wastedBytes,
    });
  }

  groups.sort((a, b) => b.wastedBytes - a.wastedBytes);

  return {
    groups,
    totalGroups: groups.length,
    totalDuplicateFiles: groups.reduce((acc, g) => acc + g.count, 0),
    totalWastedBytes,
  };
}

/**
 * Select which file to KEEP and which to mark as duplicate candidates.
 */
export function selectDuplicateCandidates(group, rule = 'keep_oldest', options = {}) {
  const files = [...group.files];
  if (files.length < 2) return { keep: files[0] || null, candidates: [] };

  const getTs = (f) => f.metadata?.capturedAt ?? f.modifiedAt ?? f.createdAt ?? 0;
  const getRes = (f) => (f.metadata?.width || 0) * (f.metadata?.height || 0);

  files.sort((a, b) => {
    switch (rule) {
      case 'keep_oldest':
        return getTs(a) - getTs(b);
      case 'keep_newest':
        return getTs(b) - getTs(a);
      case 'keep_largest':
        return (b.size || 0) - (a.size || 0);
      case 'keep_smallest':
        return (a.size || 0) - (b.size || 0);
      case 'keep_highest_resolution':
        return getRes(b) - getRes(a);
      case 'keep_preferred_dir': {
        const pref = (options.preferredDir || '').toLowerCase();
        const aMatch = (a.parentPath || '').toLowerCase().includes(pref) ? 1 : 0;
        const bMatch = (b.parentPath || '').toLowerCase().includes(pref) ? 1 : 0;
        return bMatch - aMatch;
      }
      case 'keep_preferred_format': {
        const fmt = (options.preferredFormat || '').toLowerCase().replace(/^\./, '');
        const aMatch = (a.extension || '').toLowerCase() === fmt ? 1 : 0;
        const bMatch = (b.extension || '').toLowerCase() === fmt ? 1 : 0;
        return bMatch - aMatch;
      }
      default:
        return 0;
    }
  });

  return {
    keep: files[0],
    candidates: files.slice(1),
  };
}
