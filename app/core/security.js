/**
 * Security & Data Safety utilities.
 * Shared across Browser, Desktop, and Android environments.
 */

export class SecurityError extends Error {
  constructor(message, code = 'SECURITY_ERROR') {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
  }
}

const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/**
 * Validate and sanitize a single filename (not a path).
 * Rejects empty names, '.', '..', path separators, and control characters.
 */
export function sanitizeFilename(name, { replaceInvalid = false } = {}) {
  if (typeof name !== 'string') {
    throw new SecurityError('Filename must be a string', 'INVALID_FILENAME');
  }
  if (name.includes('\0')) {
    throw new SecurityError('Filename contains null byte', 'NULL_BYTE');
  }

  let cleaned = name;
  if (replaceInvalid) {
    cleaned = cleaned
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/[. ]+$/, '')
      .trim();
  } else {
    if (/[/\\]/.test(cleaned)) {
      throw new SecurityError('Filename cannot contain path separators', 'PATH_SEPARATOR');
    }
    if (/[\x00-\x1F]/.test(cleaned)) {
      throw new SecurityError('Filename contains control characters', 'CONTROL_CHAR');
    }
  }

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new SecurityError(`Invalid filename: "${name}"`, 'INVALID_FILENAME');
  }

  const base = cleaned.split('.')[0].toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(base)) {
    if (replaceInvalid) {
      cleaned = `_${cleaned}`;
    } else {
      throw new SecurityError(`Reserved filename: "${name}"`, 'RESERVED_FILENAME');
    }
  }

  return cleaned;
}

/**
 * Normalize a relative path within an authorized root.
 * Throws SecurityError on path traversal ('..'), null bytes, or absolute paths.
 */
export function normalizeRelativePath(relPath) {
  if (relPath === '' || relPath === '/' || relPath == null) return '';
  if (typeof relPath !== 'string') {
    throw new SecurityError('Path must be a string', 'INVALID_PATH');
  }
  if (relPath.includes('\0')) {
    throw new SecurityError('Path contains null byte', 'NULL_BYTE');
  }
  if (/^[a-zA-Z]:/.test(relPath) || relPath.startsWith('\\\\')) {
    throw new SecurityError('Absolute or UNC paths are not allowed', 'ABSOLUTE_PATH');
  }

  const parts = relPath.replace(/\\/g, '/').split('/');
  const normalized = [];

  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      throw new SecurityError(`Path traversal detected in "${relPath}"`, 'PATH_TRAVERSAL');
    }
    if (/[\x00-\x1F]/.test(part)) {
      throw new SecurityError('Path segment contains control characters', 'CONTROL_CHAR');
    }
    normalized.push(part);
  }

  return normalized.join('/');
}

/**
 * Join relative path segments safely.
 */
export function joinRelativePath(...segments) {
  const joined = segments.filter((s) => s !== '' && s != null).join('/');
  return normalizeRelativePath(joined);
}

/**
 * Get parent relative path and basename.
 */
export function splitRelativePath(relPath) {
  const norm = normalizeRelativePath(relPath);
  if (!norm) return { parent: '', name: '' };
  const idx = norm.lastIndexOf('/');
  if (idx === -1) return { parent: '', name: norm };
  return {
    parent: norm.slice(0, idx),
    name: norm.slice(idx + 1),
  };
}

/**
 * Validate an archive entry path before extraction (Zip Slip protection).
 */
export function validateArchiveEntryPath(entryPath) {
  if (typeof entryPath !== 'string' || !entryPath) {
    throw new SecurityError('Empty archive entry path', 'INVALID_ARCHIVE_ENTRY');
  }
  if (entryPath.startsWith('/') || entryPath.startsWith('\\') || /^[a-zA-Z]:/.test(entryPath)) {
    throw new SecurityError(`Absolute archive entry rejected: "${entryPath}"`, 'ZIP_SLIP');
  }
  return normalizeRelativePath(entryPath);
}

/**
 * Guard against symbolic link loops during recursive directory traversal.
 */
export class SymlinkLoopGuard {
  constructor() {
    this.visited = new Set();
  }

  /**
   * Returns true if safe to enter, false if already visited (loop detected).
   */
  enter(identifier) {
    if (!identifier) return true;
    if (this.visited.has(identifier)) {
      return false;
    }
    this.visited.add(identifier);
    return true;
  }

  leave(identifier) {
    if (identifier) {
      this.visited.delete(identifier);
    }
  }
}

/**
 * Escape HTML special characters for safe rendering.
 */
export function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strip dangerous scripts, event handlers, and active elements from untrusted HTML/SVG
 * before previewing.
 */
export function sanitizePreviewHtml(html) {
  if (typeof html !== 'string') return '';
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
    .replace(/<object\b[^<]*(?:(?!<\/object>)<[^<]*)*<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(/<foreignObject\b[^<]*(?:(?!<\/foreignObject>)<[^<]*)*<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|xlink:href)\s*=\s*(["'])\s*(?:javascript:|vbscript:|data:text\/html)[^"']*\2/gi, '$1=$2#$2');
}
