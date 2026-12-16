/**
 * Natural Sorting, Multi-Level Sorting, and Grouping Engine.
 * Handles natural sequences like DJI_2.MP4 < DJI_10.MP4.
 */

const TOKEN_RE = /(\d+|\D+)/g;

/**
 * Natural string comparator.
 */
export function naturalCompare(a, b, caseSensitive = false) {
  const strA = String(a ?? '');
  const strB = String(b ?? '');
  const normA = caseSensitive ? strA : strA.toLowerCase();
  const normB = caseSensitive ? strB : strB.toLowerCase();

  if (normA === normB) {
    return strA.localeCompare(strB);
  }

  const tokensA = normA.match(TOKEN_RE) || [];
  const tokensB = normB.match(TOKEN_RE) || [];
  const len = Math.min(tokensA.length, tokensB.length);

  for (let i = 0; i < len; i++) {
    const ta = tokensA[i];
    const tb = tokensB[i];
    if (ta === tb) continue;

    const isNumA = /^\d+$/.test(ta);
    const isNumB = /^\d+$/.test(tb);

    if (isNumA && isNumB) {
      const numA = BigInt(ta);
      const numB = BigInt(tb);
      if (numA !== numB) {
        return numA < numB ? -1 : 1;
      }
      // Tie-break by string length (e.g. "02" vs "2")
      if (ta.length !== tb.length) {
        return ta.length - tb.length;
      }
    } else if (isNumA !== isNumB) {
      return isNumA ? -1 : 1;
    } else {
      const cmp = ta < tb ? -1 : 1;
      return cmp;
    }
  }

  return tokensA.length - tokensB.length;
}

function getFieldValue(item, field) {
  switch (field) {
    case 'natural':
    case 'alphabetical':
    case 'name':
      return item.name || '';
    case 'numeric': {
      const m = String(item.name || '').match(/\d+/);
      return m ? Number(m[0]) : Number.POSITIVE_INFINITY;
    }
    case 'extension':
      return (item.extension || '').toLowerCase();
    case 'type':
    case 'category':
      return (item.category || item.mimeType || '').toLowerCase();
    case 'size':
      return item.size ?? 0;
    case 'createdAt':
      return item.createdAt ?? null;
    case 'modifiedAt':
      return item.modifiedAt ?? null;
    case 'capturedAt':
      return item.metadata?.capturedAt ?? item.capturedAt ?? null;
    case 'duration':
      return item.metadata?.duration ?? null;
    case 'resolution': {
      const w = item.metadata?.width;
      const h = item.metadata?.height;
      return (w && h) ? w * h : null;
    }
    case 'fps':
      return item.metadata?.fps ?? null;
    case 'path':
      return item.relativePath || item.path || '';
    case 'duplicateCount':
      return item.duplicateCount ?? 0;
    case 'rating':
      return item.creator?.rating ?? 0;
    case 'customOrder':
      return item.customOrder ?? Number.MAX_SAFE_INTEGER;
    default:
      return item[field] ?? item.metadata?.[field] ?? null;
  }
}

function compareValues(valA, valB, field, caseSensitive = false) {
  const nullA = valA === null || valA === undefined;
  const nullB = valB === null || valB === undefined;
  if (nullA && nullB) return 0;
  if (nullA) return 1; // push missing metadata to end
  if (nullB) return -1;

  if (field === 'natural' || field === 'path') {
    return naturalCompare(valA, valB, caseSensitive);
  }
  if (typeof valA === 'number' && typeof valB === 'number') {
    return valA - valB;
  }
  const sA = caseSensitive ? String(valA) : String(valA).toLowerCase();
  const sB = caseSensitive ? String(valB) : String(valB).toLowerCase();
  if (sA === sB) return 0;
  return sA < sB ? -1 : 1;
}

/**
 * Multi-level sort with independent directions and folder positioning.
 * @param {Array} items
 * @param {Array<{field: string, direction: 'asc'|'desc', caseSensitive?: boolean}>} sortConfigs
 * @param {{folderPosition?: 'first'|'last'|'mixed'}} options
 */
export function multiLevelSort(items, sortConfigs = [{ field: 'natural', direction: 'asc' }], options = {}) {
  const { folderPosition = 'first' } = options;
  const configs = sortConfigs.length ? sortConfigs : [{ field: 'natural', direction: 'asc' }];

  return [...items].sort((a, b) => {
    if (folderPosition !== 'mixed') {
      const aDir = a.isDirectory ? 1 : 0;
      const bDir = b.isDirectory ? 1 : 0;
      if (aDir !== bDir) {
        return folderPosition === 'first' ? bDir - aDir : aDir - bDir;
      }
    }

    for (const cfg of configs) {
      const dir = cfg.direction === 'desc' ? -1 : 1;
      const valA = getFieldValue(a, cfg.field);
      const valB = getFieldValue(b, cfg.field);
      const cmp = compareValues(valA, valB, cfg.field, cfg.caseSensitive);
      if (cmp !== 0) {
        // Keep nulls at end regardless of direction unless both null
        if (valA == null || valB == null) return cmp;
        return cmp * dir;
      }
    }

    return naturalCompare(a.name, b.name);
  });
}

function formatIsoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function getSizeRangeLabel(size) {
  if (size == null) return 'Unknown Size';
  if (size === 0) return 'Empty (0 B)';
  if (size < 1024 * 1024) return 'Small (< 1 MB)';
  if (size < 50 * 1024 * 1024) return 'Medium (1 MB – 50 MB)';
  if (size < 500 * 1024 * 1024) return 'Large (50 MB – 500 MB)';
  if (size < 2 * 1024 * 1024 * 1024) return 'Very Large (500 MB – 2 GB)';
  return 'Huge (≥ 2 GB)';
}

/**
 * Group items by a specified criterion.
 * Returns Map<string, Array> preserving insertion order.
 */
export function groupItems(items, groupBy) {
  if (!groupBy || groupBy === 'none') {
    return new Map([['All Items', items]]);
  }

  const groups = new Map();
  const add = (key, item) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  };

  for (const item of items) {
    const dateTs = (groupBy === 'created_month' || groupBy === 'created_year')
      ? (item.createdAt ?? item.metadata?.capturedAt ?? item.modifiedAt)
      : (item.metadata?.capturedAt ?? item.modifiedAt ?? item.createdAt);
    const d = dateTs ? new Date(dateTs) : null;

    switch (groupBy) {
      case 'year':
      case 'created_year':
        add(d ? String(d.getFullYear()) : 'Unknown Date', item);
        break;
      case 'month':
      case 'created_month':
        add(d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` : 'Unknown Date', item);
        break;
      case 'week':
        add(d ? formatIsoWeek(d) : 'Unknown Date', item);
        break;
      case 'day':
        add(d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : 'Unknown Date', item);
        break;
      case 'type':
        add(item.isDirectory ? 'Folders' : (item.category || 'Other'), item);
        break;
      case 'extension':
        add(item.isDirectory ? 'Folders' : (item.extension ? `.${item.extension.toUpperCase()}` : 'No Extension'), item);
        break;
      case 'parent':
        add(item.parentPath || '/', item);
        break;
      case 'camera': {
        const cam = [item.metadata?.cameraMake, item.metadata?.cameraModel].filter(Boolean).join(' ');
        add(cam || item.metadata?.cameraSource || 'Unknown Camera', item);
        break;
      }
      case 'resolution':
        add(item.metadata?.width && item.metadata?.height ? `${item.metadata.width}×${item.metadata.height}` : 'Unknown Resolution', item);
        break;
      case 'orientation':
        add(item.metadata?.orientation || 'Unknown Orientation', item);
        break;
      case 'sizeRange':
        add(item.isDirectory ? 'Folders' : getSizeRangeLabel(item.size), item);
        break;
      case 'tags': {
        const tags = item.creator?.tags;
        if (Array.isArray(tags) && tags.length > 0) {
          for (const tag of tags) add(tag, item);
        } else {
          add('Untagged', item);
        }
        break;
      }
      case 'custom':
        add(item.creator?.workflowCategory || 'Uncategorized', item);
        break;
      default:
        add('All Items', item);
    }
  }

  return groups;
}
