/**
 * Master Filtration Engine.
 * Supports unlimited nested AND/OR/NOT groups, 30+ fields, all operators,
 * human-readable size units, timezone-aware inclusive date ranges, and presets.
 */

const SIZE_MULTIPLIERS = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

export function toBytes(value, unit = 'B') {
  const num = Number(value);
  if (Number.isNaN(num)) return null;
  const mult = SIZE_MULTIPLIERS[String(unit).toUpperCase()] || 1;
  return num * mult;
}

export function formatBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return 'Unavailable';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024)));
  const val = bytes / (1024 ** i);
  return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(2)} ${units[i]}`;
}

/**
 * Compute start/end epoch ms for a YYYY-MM-DD date string in a given timezone (or local).
 */
export function getDayBoundsInTimezone(dateStr, timeZone) {
  if (!dateStr) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
  if (!m) {
    const ts = new Date(dateStr).getTime();
    return Number.isNaN(ts) ? null : { start: ts, end: ts };
  }
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);

  if (!timeZone) {
    const start = new Date(y, mo, d, 0, 0, 0, 0).getTime();
    const end = new Date(y, mo, d, 23, 59, 59, 999).getTime();
    return { start, end };
  }

  // Compute offset for the target timezone at midday UTC to avoid DST edge cases
  const approxUtc = Date.UTC(y, mo, d, 12, 0, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(approxUtc));

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const tzAsUtc = Date.UTC(
    Number(map.year), Number(map.month) - 1, Number(map.day),
    Number(map.hour === '24' ? '0' : map.hour), Number(map.minute), Number(map.second)
  );
  const offsetMs = tzAsUtc - approxUtc;
  const start = Date.UTC(y, mo, d, 0, 0, 0, 0) - offsetMs;
  const end = Date.UTC(y, mo, d, 23, 59, 59, 999) - offsetMs;
  return { start, end };
}

export const FILTER_FIELDS = [
  { id: 'name', label: 'File Name', type: 'string' },
  { id: 'extension', label: 'Extension', type: 'string' },
  { id: 'category', label: 'File Category', type: 'enum', options: ['image', 'video', 'audio', 'document', 'archive', 'project', 'folder', 'other'] },
  { id: 'mimeType', label: 'MIME Type', type: 'string' },
  { id: 'size', label: 'File Size', type: 'size' },
  { id: 'relativePath', label: 'Directory Path', type: 'string' },
  { id: 'parentPath', label: 'Parent Folder', type: 'string' },
  { id: 'depth', label: 'Directory Depth', type: 'number' },
  { id: 'createdAt', label: 'Date Created', type: 'date' },
  { id: 'modifiedAt', label: 'Date Modified', type: 'date' },
  { id: 'accessedAt', label: 'Date Accessed', type: 'date' },
  { id: 'capturedAt', label: 'Media Capture Date', type: 'date' },
  { id: 'hidden', label: 'Hidden Status', type: 'boolean' },
  { id: 'empty', label: 'Empty Status', type: 'boolean' },
  { id: 'duplicate', label: 'Duplicate Status', type: 'boolean' },
  { id: 'permissions', label: 'File Permissions', type: 'string' },
  { id: 'imageResolution', label: 'Image Resolution (px)', type: 'number' },
  { id: 'videoResolution', label: 'Video Resolution (px)', type: 'number' },
  { id: 'videoDuration', label: 'Video Duration (s)', type: 'number' },
  { id: 'audioDuration', label: 'Audio Duration (s)', type: 'number' },
  { id: 'fps', label: 'Frame Rate (FPS)', type: 'number' },
  { id: 'aspectRatio', label: 'Aspect Ratio', type: 'string' },
  { id: 'orientation', label: 'Orientation', type: 'enum', options: ['landscape', 'portrait', 'square'] },
  { id: 'codec', label: 'Codec', type: 'string' },
  { id: 'bitrate', label: 'Bitrate (bps)', type: 'number' },
  { id: 'camera', label: 'Camera Make & Model', type: 'string' },
  { id: 'gps', label: 'GPS Metadata', type: 'object' },
  { id: 'tags', label: 'Tags', type: 'array' },
  { id: 'rating', label: 'Rating', type: 'number' },
  { id: 'customMetadata', label: 'Custom Metadata', type: 'string' },
];

export function extractField(item, field) {
  switch (field) {
    case 'name': return item.name ?? '';
    case 'extension': return (item.extension ?? '').toLowerCase();
    case 'category': return item.category ?? (item.isDirectory ? 'folder' : 'other');
    case 'mimeType': return item.mimeType ?? '';
    case 'size': return item.size ?? null;
    case 'relativePath': return item.relativePath ?? item.path ?? '';
    case 'parentPath': return item.parentPath ?? '';
    case 'depth': {
      if (item.depth != null) return item.depth;
      const p = (item.relativePath || '').replace(/^\/+|\/+$/g, '');
      return p ? p.split('/').length - 1 : 0;
    }
    case 'createdAt': return item.createdAt ?? null;
    case 'modifiedAt': return item.modifiedAt ?? null;
    case 'accessedAt': return item.accessedAt ?? null;
    case 'capturedAt': return item.metadata?.capturedAt ?? item.capturedAt ?? null;
    case 'hidden': return Boolean(item.hidden || (item.name && item.name.startsWith('.')));
    case 'empty': return item.isDirectory ? (item.childCount === 0 || item.isEmpty === true) : (item.size === 0);
    case 'duplicate': return Boolean(item.isDuplicate || (item.duplicateCount && item.duplicateCount > 1));
    case 'permissions': return item.permissions ?? null;
    case 'imageResolution':
      return item.category === 'image' && item.metadata?.width && item.metadata?.height
        ? item.metadata.width * item.metadata.height
        : null;
    case 'videoResolution':
      return item.category === 'video' && item.metadata?.width && item.metadata?.height
        ? item.metadata.width * item.metadata.height
        : null;
    case 'videoDuration':
      return item.category === 'video' ? (item.metadata?.duration ?? null) : null;
    case 'audioDuration':
      return item.category === 'audio' ? (item.metadata?.duration ?? null) : null;
    case 'fps': return item.metadata?.fps ?? null;
    case 'aspectRatio': return item.metadata?.aspectRatio ?? null;
    case 'orientation': return item.metadata?.orientation ?? null;
    case 'codec': return item.metadata?.codec ?? null;
    case 'bitrate': return item.metadata?.bitrate ?? null;
    case 'camera': {
      const parts = [item.metadata?.cameraMake, item.metadata?.cameraModel, item.metadata?.cameraSource].filter(Boolean);
      return parts.length ? parts.join(' ') : null;
    }
    case 'gps': return item.metadata?.gps ?? null;
    case 'tags': return item.creator?.tags ?? item.tags ?? [];
    case 'rating': return item.creator?.rating ?? null;
    case 'customMetadata': {
      const notes = item.creator?.notes || '';
      const wf = item.creator?.workflowCategory || '';
      const custom = item.creator?.custom ? JSON.stringify(item.creator.custom) : '';
      const combined = [wf, notes, custom].filter(Boolean).join(' ');
      return combined || null;
    }
    default:
      return item[field] ?? item.metadata?.[field] ?? null;
  }
}

export function evaluateCondition(item, cond, options = {}) {
  const { timeZone, now = Date.now() } = options;
  const raw = extractField(item, cond.field);
  const op = cond.operator;

  if (op === 'exists') {
    return raw !== null && raw !== undefined && raw !== '';
  }
  if (op === 'not_exists') {
    return raw === null || raw === undefined || raw === '';
  }
  if (op === 'is_empty') {
    if (Array.isArray(raw)) return raw.length === 0;
    if (typeof raw === 'boolean') return raw === true;
    return raw === null || raw === undefined || raw === '' || raw === 0;
  }
  if (op === 'is_not_empty') {
    if (Array.isArray(raw)) return raw.length > 0;
    if (typeof raw === 'boolean') return raw === false;
    return raw !== null && raw !== undefined && raw !== '' && raw !== 0;
  }

  if (raw === null || raw === undefined) return false;

  // Array fields (e.g. tags)
  if (Array.isArray(raw)) {
    const lowerArr = raw.map((x) => String(x).toLowerCase());
    const targets = Array.isArray(cond.value)
      ? cond.value.map((x) => String(x).toLowerCase())
      : String(cond.value ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

    if (op === 'matches_any' || op === 'contains') {
      return targets.some((t) => lowerArr.includes(t));
    }
    if (op === 'matches_all') {
      return targets.length > 0 && targets.every((t) => lowerArr.includes(t));
    }
    if (op === 'not_contains') {
      return !targets.some((t) => lowerArr.includes(t));
    }
    if (op === 'equals') {
      return targets.some((t) => lowerArr.includes(t));
    }
  }

  // Size conversion
  const normalizeNum = (val, unit) => {
    if (cond.field === 'size' && unit) return toBytes(val, unit);
    return Number(val);
  };

  // Date operators
  if (['before', 'after', 'last_n_days', 'date_range'].includes(op)) {
    const itemTs = typeof raw === 'number' ? raw : new Date(raw).getTime();
    if (Number.isNaN(itemTs)) return false;

    if (op === 'before') {
      const bounds = getDayBoundsInTimezone(cond.value, timeZone);
      return bounds ? itemTs < bounds.start : false;
    }
    if (op === 'after') {
      const bounds = getDayBoundsInTimezone(cond.value, timeZone);
      return bounds ? itemTs > bounds.end : false;
    }
    if (op === 'last_n_days') {
      const days = Number(cond.value);
      if (Number.isNaN(days)) return false;
      const cutoff = now - days * 86400000;
      return itemTs >= cutoff && itemTs <= now;
    }
    if (op === 'date_range') {
      const startBounds = getDayBoundsInTimezone(cond.value, timeZone);
      const endBounds = getDayBoundsInTimezone(cond.value2 ?? cond.value, timeZone);
      if (!startBounds || !endBounds) return false;
      return itemTs >= startBounds.start && itemTs <= endBounds.end;
    }
  }

  // Numeric comparisons
  if (['gt', 'lt', 'gte', 'lte', 'between'].includes(op)) {
    const numRaw = Number(raw);
    if (Number.isNaN(numRaw)) return false;
    const v1 = normalizeNum(cond.value, cond.unit);
    if (Number.isNaN(v1)) return false;
    if (op === 'gt') return numRaw > v1;
    if (op === 'lt') return numRaw < v1;
    if (op === 'gte') return numRaw >= v1;
    if (op === 'lte') return numRaw <= v1;
    if (op === 'between') {
      const v2 = normalizeNum(cond.value2, cond.unit2 || cond.unit);
      if (Number.isNaN(v2)) return false;
      return numRaw >= Math.min(v1, v2) && numRaw <= Math.max(v1, v2);
    }
  }

  // Boolean
  if (typeof raw === 'boolean') {
    const targetBool = cond.value === true || cond.value === 'true';
    if (op === 'equals') return raw === targetBool;
    if (op === 'not_equals') return raw !== targetBool;
  }

  // String / Enum / Regex
  const strRaw = String(raw);
  const cs = Boolean(cond.caseSensitive);
  const cmpRaw = cs ? strRaw : strRaw.toLowerCase();
  const strVal = String(cond.value ?? '');
  const cmpVal = cs ? strVal : strVal.toLowerCase();
  const normExt = (v) => (cond.field === 'extension' ? v.replace(/^\./, '') : v);

  switch (op) {
    case 'equals':
      if (cond.field === 'size') return Number(raw) === normalizeNum(cond.value, cond.unit);
      return cmpRaw === normExt(cmpVal);
    case 'not_equals':
      if (cond.field === 'size') return Number(raw) !== normalizeNum(cond.value, cond.unit);
      return cmpRaw !== normExt(cmpVal);
    case 'contains':
      return cmpRaw.includes(cmpVal);
    case 'not_contains':
      return !cmpRaw.includes(cmpVal);
    case 'starts_with':
      return cmpRaw.startsWith(cmpVal);
    case 'ends_with':
      return cmpRaw.endsWith(cmpVal);
    case 'regex': {
      try {
        const re = new RegExp(strVal, cs ? '' : 'i');
        return re.test(strRaw);
      } catch {
        return false;
      }
    }
    case 'matches_any': {
      const list = Array.isArray(cond.value)
        ? cond.value
        : strVal.split(',').map((s) => s.trim()).filter(Boolean);
      return list.some((v) => {
        const nv = normExt(cs ? v : v.toLowerCase());
        return cmpRaw === nv;
      });
    }
    case 'matches_all': {
      const list = Array.isArray(cond.value)
        ? cond.value
        : strVal.split(',').map((s) => s.trim()).filter(Boolean);
      return list.length > 0 && list.every((v) => cmpRaw.includes(cs ? v : v.toLowerCase()));
    }
    default:
      return false;
  }
}

/**
 * Evaluate a nested filter group:
 * { type: 'group', logic: 'AND'|'OR'|'NOT', children: [condition | group, ...] }
 */
export function evaluateFilterGroup(item, group, options = {}) {
  if (!group || !Array.isArray(group.children) || group.children.length === 0) {
    return true;
  }

  const logic = (group.logic || 'AND').toUpperCase();
  const evalNode = (node) => {
    if (node.type === 'group' || Array.isArray(node.children)) {
      return evaluateFilterGroup(item, node, options);
    }
    return evaluateCondition(item, node, options);
  };

  if (logic === 'AND') {
    return group.children.every(evalNode);
  }
  if (logic === 'OR') {
    return group.children.some(evalNode);
  }
  if (logic === 'NOT') {
    return !group.children.some(evalNode);
  }
  return true;
}

export function applyFilters(items, rootGroup, options = {}) {
  if (!rootGroup || !rootGroup.children || rootGroup.children.length === 0) {
    return items;
  }
  return items.filter((item) => evaluateFilterGroup(item, rootGroup, options));
}

export function formatFilterExpression(group) {
  if (!group || !group.children || group.children.length === 0) return '(No active filters)';
  const logic = (group.logic || 'AND').toUpperCase();
  const parts = group.children.map((child) => {
    if (child.type === 'group' || Array.isArray(child.children)) {
      return `(${formatFilterExpression(child)})`;
    }
    const val = child.value2 != null ? `${child.value}..${child.value2}` : (child.value ?? '');
    const unit = child.unit ? ` ${child.unit}` : '';
    return `${child.field} ${child.operator} ${val}${unit}`.trim();
  });
  if (logic === 'NOT') {
    return `NOT (${parts.join(' OR ')})`;
  }
  return parts.join(` ${logic} `);
}

export function combineFilterPresets(presets, logic = 'AND') {
  return {
    type: 'group',
    logic,
    children: presets.map((p) => structuredClone(p.filter || p)),
  };
}
