/**
 * Bulk Rename Engine.
 * Supports find/replace, regex, prefix/suffix, char removal, case conversion,
 * sequential numbering, metadata templates, collision detection, live preview, and rollback.
 */

import { sanitizeFilename, splitRelativePath } from './security.js';

function toTitleCase(str) {
  return str.replace(/\w\S*/g, (txt) => txt.charAt(0).toUpperCase() + txt.slice(1).toLowerCase());
}

function toCamelCase(str) {
  return str
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, chr) => chr.toUpperCase())
    .replace(/^[A-Z]/, (chr) => chr.toLowerCase());
}

function toSnakeCase(str) {
  return str
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function applyCase(str, mode) {
  switch (mode) {
    case 'lower': return str.toLowerCase();
    case 'upper': return str.toUpperCase();
    case 'title': return toTitleCase(str);
    case 'camel': return toCamelCase(str);
    case 'snake': return toSnakeCase(str);
    default: return str;
  }
}

function formatDateParts(ts) {
  if (!ts) return { date: 'unknown-date', year: '0000', month: '00', day: '00' };
  const d = new Date(ts);
  const year = String(d.getFullYear());
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return { date: `${year}-${month}-${day}`, year, month, day };
}

export function computeNewFilename(item, index, config = {}) {
  const {
    find = '',
    replace = '',
    useRegex = false,
    caseSensitive = false,
    prefix = '',
    suffix = '',
    removeChars = '',
    changeCase = 'none',
    sequence = null, // { enabled, start: 1, step: 1, pad: 3, position: 'suffix'|'prefix'|'replace' }
    template = '',
    preserveExtension = true,
  } = config;

  const fullName = item.name || '';
  const dotIdx = (!item.isDirectory && preserveExtension) ? fullName.lastIndexOf('.') : -1;
  let stem = dotIdx > 0 ? fullName.slice(0, dotIdx) : fullName;
  const ext = dotIdx > 0 ? fullName.slice(dotIdx) : '';

  const seqNum = sequence?.enabled
    ? String((sequence.start ?? 1) + index * (sequence.step ?? 1)).padStart(sequence.pad ?? 3, '0')
    : '';

  if (template && template.trim()) {
    const ts = item.metadata?.capturedAt ?? item.modifiedAt ?? item.createdAt;
    const dp = formatDateParts(ts);
    const cam = [item.metadata?.cameraMake, item.metadata?.cameraModel].filter(Boolean).join('_')
      || item.metadata?.cameraSource
      || 'UnknownCamera';
    const res = (item.metadata?.width && item.metadata?.height)
      ? `${item.metadata.width}x${item.metadata.height}`
      : 'UnknownRes';

    stem = template
      .replace(/\{name\}/g, stem)
      .replace(/\{ext\}/g, ext.replace(/^\./, ''))
      .replace(/\{num\}/g, seqNum || String(index + 1).padStart(3, '0'))
      .replace(/\{date\}/g, dp.date)
      .replace(/\{year\}/g, dp.year)
      .replace(/\{month\}/g, dp.month)
      .replace(/\{day\}/g, dp.day)
      .replace(/\{camera\}/g, cam.replace(/\s+/g, '_'))
      .replace(/\{resolution\}/g, res)
      .replace(/\{category\}/g, item.category || 'other');
  } else {
    if (find) {
      if (useRegex) {
        try {
          const re = new RegExp(find, caseSensitive ? 'g' : 'gi');
          stem = stem.replace(re, replace);
        } catch {
          // invalid regex leaves stem unchanged
        }
      } else {
        if (caseSensitive) {
          stem = stem.split(find).join(replace);
        } else {
          const esc = find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          stem = stem.replace(new RegExp(esc, 'gi'), replace);
        }
      }
    }

    if (removeChars) {
      const chars = new Set(removeChars.split(''));
      stem = [...stem].filter((c) => !chars.has(c)).join('');
    }

    if (changeCase && changeCase !== 'none') {
      stem = applyCase(stem, changeCase);
    }

    if (prefix) stem = `${prefix}${stem}`;
    if (suffix) stem = `${stem}${suffix}`;

    if (sequence?.enabled) {
      if (sequence.position === 'prefix') stem = `${seqNum}_${stem}`;
      else if (sequence.position === 'replace') stem = `${seqNum}`;
      else stem = `${stem}_${seqNum}`;
    }
  }

  const candidate = `${stem}${ext}`;
  try {
    return sanitizeFilename(candidate, { replaceInvalid: true });
  } catch {
    return fullName;
  }
}

/**
 * Generate a dry-run preview with collision detection.
 */
export function planBulkRename(items, config = {}, existingSiblingNamesByParent = new Map()) {
  const plan = [];
  const targetNamesByParent = new Map();
  const selectedPaths = new Set(items.map((i) => i.relativePath));

  items.forEach((item, index) => {
    const { parent } = splitRelativePath(item.relativePath || item.name);
    const newName = computeNewFilename(item, index, config);
    const newRelativePath = parent ? `${parent}/${newName}` : newName;
    const changed = newName !== item.name;

    if (!targetNamesByParent.has(parent)) {
      targetNamesByParent.set(parent, new Map());
    }
    const parentCounts = targetNamesByParent.get(parent);
    parentCounts.set(newName.toLowerCase(), (parentCounts.get(newName.toLowerCase()) || 0) + 1);

    plan.push({
      item,
      oldName: item.name,
      newName,
      oldPath: item.relativePath,
      newPath: newRelativePath,
      parent,
      changed,
      conflict: false,
      conflictReason: null,
    });
  });

  // Detect collisions
  for (const entry of plan) {
    const parentCounts = targetNamesByParent.get(entry.parent);
    if ((parentCounts.get(entry.newName.toLowerCase()) || 0) > 1) {
      entry.conflict = true;
      entry.conflictReason = 'Duplicate target filename in batch';
      continue;
    }

    const siblings = existingSiblingNamesByParent.get(entry.parent);
    if (siblings && entry.changed) {
      const targetLower = entry.newName.toLowerCase();
      // Conflict if an unselected sibling already has this name
      const conflictingSibling = [...siblings].find(
        (s) => s.toLowerCase() === targetLower && !selectedPaths.has(entry.parent ? `${entry.parent}/${s}` : s)
      );
      if (conflictingSibling) {
        entry.conflict = true;
        entry.conflictReason = `File "${conflictingSibling}" already exists in folder`;
      }
    }
  }

  return {
    entries: plan,
    hasConflicts: plan.some((e) => e.conflict),
    changedCount: plan.filter((e) => e.changed).length,
  };
}

/**
 * Execute planned renames using the adapter, returning a rollback manifest.
 */
export async function executeBulkRename(adapter, rootId, planEntries) {
  const succeeded = [];
  const failed = [];

  for (const entry of planEntries) {
    if (!entry.changed) continue;
    if (entry.conflict) {
      failed.push({ entry, error: entry.conflictReason || 'Name conflict' });
      continue;
    }
    try {
      await adapter.rename(rootId, entry.oldPath, entry.newName);
      succeeded.push({
        rootId,
        fromPath: entry.newPath,
        originalName: entry.oldName,
        newName: entry.newName,
      });
    } catch (err) {
      failed.push({ entry, error: err.message });
    }
  }

  return { succeeded, failed };
}

/**
 * Rollback a previous bulk rename operation.
 */
export async function rollbackBulkRename(adapter, rollbackItems) {
  const reverted = [];
  const failed = [];
  for (let i = rollbackItems.length - 1; i >= 0; i--) {
    const r = rollbackItems[i];
    try {
      await adapter.rename(r.rootId, r.fromPath, r.originalName);
      reverted.push(r);
    } catch (err) {
      failed.push({ item: r, error: err.message });
    }
  }
  return { reverted, failed };
}
