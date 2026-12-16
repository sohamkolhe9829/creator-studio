/**
 * Universal Recursive Search Engine.
 * Supports progressive scanning, cancellation, regex, globs, multi-keyword,
 * include/exclude patterns, depth limits, metadata & content search, and live stats.
 */

export function globToRegex(glob, caseSensitive = false) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, caseSensitive ? '' : 'i');
}

export function matchesSearchQuery(item, queryConfig = {}) {
  const {
    query = '',
    mode = 'partial', // 'partial' | 'exact' | 'regex' | 'glob'
    caseSensitive = false,
    searchIn = 'name', // 'name' | 'path' | 'folder' | 'extension' | 'metadata' | 'all'
    includePatterns = [],
    excludePatterns = [],
    extensions = [],
    minDepth = null,
    maxDepth = null,
    contentMatched = null,
  } = queryConfig;

  const name = item.name || '';
  const relPath = item.relativePath || name;
  const depth = item.depth != null
    ? item.depth
    : (relPath ? relPath.replace(/^\/+|\/+$/g, '').split('/').length - 1 : 0);

  if (minDepth != null && depth < minDepth) return false;
  if (maxDepth != null && depth > maxDepth) return false;

  if (extensions.length > 0) {
    const ext = (item.extension || '').toLowerCase();
    const normExts = extensions.map((e) => e.replace(/^\./, '').toLowerCase());
    if (!normExts.includes(ext)) return false;
  }

  if (excludePatterns.length > 0) {
    for (const pat of excludePatterns) {
      if (pat && globToRegex(pat, caseSensitive).test(name)) return false;
      if (pat && globToRegex(pat, caseSensitive).test(relPath)) return false;
    }
  }

  if (includePatterns.length > 0) {
    const ok = includePatterns.some((pat) =>
      pat && (globToRegex(pat, caseSensitive).test(name) || globToRegex(pat, caseSensitive).test(relPath))
    );
    if (!ok) return false;
  }

  if (!query || !query.trim()) {
    return true;
  }

  if (contentMatched === true) return true;

  let targetText = name;
  if (searchIn === 'path') targetText = relPath;
  else if (searchIn === 'folder') targetText = item.parentPath || '';
  else if (searchIn === 'extension') targetText = item.extension || '';
  else if (searchIn === 'metadata') {
    targetText = JSON.stringify({
      ...(item.metadata || {}),
      ...(item.creator || {}),
    });
  } else if (searchIn === 'all') {
    targetText = `${name} ${relPath} ${JSON.stringify(item.metadata || {})} ${JSON.stringify(item.creator || {})}`;
  }

  if (mode === 'regex') {
    try {
      const re = new RegExp(query, caseSensitive ? '' : 'i');
      return re.test(targetText);
    } catch {
      return false;
    }
  }

  if (mode === 'glob') {
    return globToRegex(query, caseSensitive).test(targetText);
  }

  if (mode === 'exact') {
    return caseSensitive ? targetText === query : targetText.toLowerCase() === query.toLowerCase();
  }

  // Multi-keyword partial match (space-separated tokens all must match)
  const keywords = query.trim().split(/\s+/).filter(Boolean);
  const hay = caseSensitive ? targetText : targetText.toLowerCase();
  return keywords.every((kw) => hay.includes(caseSensitive ? kw : kw.toLowerCase()));
}

/**
 * Progressive recursive search across one or more authorized roots.
 */
export async function executeRecursiveSearch({
  adapter,
  roots = [],
  queryConfig = {},
  onProgress = null,
  onBatch = null,
  signal = null,
  batchSize = 50,
}) {
  const startTime = Date.now();
  const stats = {
    filesScanned: 0,
    foldersScanned: 0,
    matchingFiles: 0,
    totalMatchingSize: 0,
    elapsedMs: 0,
    scanSpeed: 0,
    skippedFiles: 0,
    permissionErrors: 0,
    currentLocation: '',
    cancelled: false,
  };

  const results = [];
  let batch = [];

  const emitProgress = () => {
    const elapsed = Math.max(1, Date.now() - startTime);
    stats.elapsedMs = elapsed;
    stats.scanSpeed = Math.round(((stats.filesScanned + stats.foldersScanned) / elapsed) * 1000);
    if (onProgress) onProgress({ ...stats });
  };

  const flushBatch = () => {
    if (batch.length > 0 && onBatch) {
      onBatch(batch);
      batch = [];
    }
  };

  const recursive = queryConfig.recursive !== false;
  const searchContent = Boolean(queryConfig.searchContent && queryConfig.query);
  const TEXT_SEARCH_EXTS = new Set(['txt', 'md', 'json', 'csv', 'xml', 'html', 'htm', 'js', 'ts', 'py', 'srt', 'log', 'yaml', 'yml']);

  for (const root of roots) {
    if (signal?.aborted) {
      stats.cancelled = true;
      break;
    }

    await adapter.walkDirectory(root.rootId, root.startPath || '', {
      recursive,
      maxDepth: queryConfig.maxDepth ?? Infinity,
      signal,
      onEntry: async (entry) => {
        if (signal?.aborted) {
          stats.cancelled = true;
          return false;
        }

        stats.currentLocation = entry.relativePath || entry.name;
        if (entry.isDirectory) {
          stats.foldersScanned++;
        } else {
          stats.filesScanned++;
        }

        let contentMatched = false;
        if (searchContent && !entry.isDirectory && TEXT_SEARCH_EXTS.has((entry.extension || '').toLowerCase()) && (entry.size || 0) <= 2 * 1024 * 1024) {
          try {
            const text = await adapter.readTextSlice(root.rootId, entry.relativePath, 0, 512 * 1024);
            const hay = queryConfig.caseSensitive ? text : text.toLowerCase();
            const needle = queryConfig.caseSensitive ? queryConfig.query : queryConfig.query.toLowerCase();
            if (hay.includes(needle)) contentMatched = true;
          } catch {
            stats.skippedFiles++;
          }
        }

        if (matchesSearchQuery(entry, { ...queryConfig, contentMatched })) {
          stats.matchingFiles++;
          if (!entry.isDirectory && entry.size) {
            stats.totalMatchingSize += entry.size;
          }
          results.push(entry);
          batch.push(entry);
          if (batch.length >= batchSize) {
            flushBatch();
          }
        }

        if ((stats.filesScanned + stats.foldersScanned) % 50 === 0) {
          emitProgress();
        }
        return true;
      },
      onError: (err) => {
        if (err?.code === 'PERMISSION_DENIED' || err?.name === 'NotAllowedError') {
          stats.permissionErrors++;
        } else {
          stats.skippedFiles++;
        }
      },
    });
  }

  flushBatch();
  emitProgress();

  return { results, stats };
}
