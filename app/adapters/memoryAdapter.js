/**
 * In-Memory Filesystem Adapter for Automated Testing.
 * Supports multiple roots, read-only roots, simulated disconnected drives,
 * insufficient space, streaming chunks, and SHA-256 hashing.
 */

import { classifyFile, extractMetadataFromBytes } from '../core/metadataExtractor.js';
import { normalizeRelativePath, splitRelativePath, joinRelativePath, SymlinkLoopGuard } from '../core/security.js';
import { createCapabilities } from './fsAdapter.js';

async function sha256Hex(uint8) {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', uint8);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(uint8).digest('hex');
}

export class MemoryFSAdapter {
  constructor() {
    this.roots = new Map();
    this.capabilities = createCapabilities({
      mode: 'memory_test',
      canPickDirectory: true,
      canRead: true,
      canWrite: true,
      canDelete: true,
      canMove: true,
      canRename: true,
      canCreateFolder: true,
      canStream: true,
      canComputeHash: true,
      canGetStorageInfo: true,
    });
  }

  addRoot({
    rootId,
    label = rootId,
    readOnly = false,
    connected = true,
    totalBytes = 100 * 1024 * 1024,
    permissionDenied = false,
  }) {
    this.roots.set(rootId, {
      rootId,
      label,
      readOnly,
      connected,
      totalBytes,
      permissionDenied,
      entries: new Map(), // relPath -> { isDirectory, bytes, createdAt, modifiedAt, metadata, isSymlinkLoop }
    });
  }

  setRootConnected(rootId, connected) {
    const r = this.roots.get(rootId);
    if (r) r.connected = connected;
  }

  _getRoot(rootId, requireWrite = false) {
    const r = this.roots.get(rootId);
    if (!r) throw new Error(`Root not found: ${rootId}`);
    if (!r.connected) {
      const err = new Error(`Storage disconnected: ${r.label}`);
      err.code = 'DISCONNECTED';
      throw err;
    }
    if (r.permissionDenied) {
      const err = new Error(`Permission denied for ${r.label}`);
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
    if (requireWrite && r.readOnly) {
      const err = new Error(`Drive is read-only: ${r.label}`);
      err.code = 'READ_ONLY';
      throw err;
    }
    return r;
  }

  _usedBytes(root) {
    let used = 0;
    for (const e of root.entries.values()) {
      if (!e.isDirectory) used += e.bytes ? e.bytes.byteLength : (e.size || 0);
    }
    return used;
  }

  async getRoots() {
    return [...this.roots.values()].map((r) => ({
      rootId: r.rootId,
      label: r.label,
      readOnly: r.readOnly,
      connected: r.connected,
    }));
  }

  async getStorageInfo(rootId) {
    const r = this._getRoot(rootId);
    const usedBytes = this._usedBytes(r);
    return {
      totalBytes: r.totalBytes,
      usedBytes,
      availableBytes: Math.max(0, r.totalBytes - usedBytes),
      readOnly: r.readOnly,
    };
  }

  _buildEntry(rootId, relPath, raw) {
    const { parent, name } = splitRelativePath(relPath);
    const cls = classifyFile(name, raw.isDirectory);
    return {
      id: `${rootId}::${relPath}`,
      rootId,
      name,
      relativePath: relPath,
      parentPath: parent,
      isDirectory: raw.isDirectory,
      size: raw.isDirectory ? 0 : (raw.bytes ? raw.bytes.byteLength : (raw.size || 0)),
      createdAt: raw.createdAt || Date.now(),
      modifiedAt: raw.modifiedAt || Date.now(),
      accessedAt: raw.accessedAt || null,
      hidden: name.startsWith('.'),
      permissions: raw.permissions || (this.roots.get(rootId).readOnly ? 'r--' : 'rw-'),
      category: cls.category,
      mimeType: cls.mimeType,
      extension: cls.extension,
      metadata: raw.metadata || {},
    };
  }

  async seedFile(rootId, relPath, content, opts = {}) {
    const r = this._getRoot(rootId, false);
    const norm = normalizeRelativePath(relPath);
    const { parent } = splitRelativePath(norm);
    if (parent) {
      await this._ensureDir(r, parent);
    }
    const bytes = typeof content === 'string'
      ? new TextEncoder().encode(content)
      : (content instanceof Uint8Array ? content : new Uint8Array(content));
    const parsedMeta = extractMetadataFromBytes(norm, bytes.slice(0, 65536), bytes.byteLength);
    r.entries.set(norm, {
      isDirectory: false,
      bytes,
      createdAt: opts.createdAt || Date.now(),
      modifiedAt: opts.modifiedAt || Date.now(),
      metadata: { ...parsedMeta, ...(opts.metadata || {}) },
    });
  }

  async _ensureDir(root, dirPath) {
    const norm = normalizeRelativePath(dirPath);
    if (!norm) return;
    const parts = norm.split('/');
    let cur = '';
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (!root.entries.has(cur)) {
        root.entries.set(cur, {
          isDirectory: true,
          createdAt: Date.now(),
          modifiedAt: Date.now(),
        });
      }
    }
  }

  async listDirectory(rootId, dirPath = '') {
    const r = this._getRoot(rootId);
    const normDir = normalizeRelativePath(dirPath);
    const out = [];
    for (const [relPath, raw] of r.entries.entries()) {
      const { parent } = splitRelativePath(relPath);
      if (parent === normDir) {
        out.push(this._buildEntry(rootId, relPath, raw));
      }
    }
    return out;
  }

  async walkDirectory(rootId, startPath = '', { recursive = true, maxDepth = Infinity, signal = null, onEntry, onError } = {}) {
    const guard = new SymlinkLoopGuard();
    const walk = async (dirPath, depth) => {
      if (signal?.aborted || depth > maxDepth) return;
      let entries;
      try {
        entries = await this.listDirectory(rootId, dirPath);
      } catch (err) {
        if (onError) onError(err);
        return;
      }

      for (const entry of entries) {
        if (signal?.aborted) return;
        const cont = await onEntry(entry);
        if (cont === false) return;
        if (entry.isDirectory && recursive && depth < maxDepth) {
          if (guard.enter(entry.relativePath)) {
            await walk(entry.relativePath, depth + 1);
            guard.leave(entry.relativePath);
          }
        }
      }
    };
    await walk(normalizeRelativePath(startPath), 0);
  }

  async exists(rootId, relPath) {
    const r = this._getRoot(rootId);
    const norm = normalizeRelativePath(relPath);
    if (!norm) return true;
    return r.entries.has(norm);
  }

  async stat(rootId, relPath) {
    const r = this._getRoot(rootId);
    const norm = normalizeRelativePath(relPath);
    const raw = r.entries.get(norm);
    if (!raw) return null;
    return this._buildEntry(rootId, norm, raw);
  }

  async createDirectory(rootId, relPath) {
    const r = this._getRoot(rootId, true);
    const norm = normalizeRelativePath(relPath);
    await this._ensureDir(r, norm);
    return this.stat(rootId, norm);
  }

  async writeFile(rootId, relPath, content, opts = {}) {
    const r = this._getRoot(rootId, true);
    const norm = normalizeRelativePath(relPath);
    const bytes = typeof content === 'string'
      ? new TextEncoder().encode(content)
      : (content instanceof Uint8Array ? content : new Uint8Array(content));

    const existing = r.entries.get(norm);
    const existingSize = existing && !existing.isDirectory ? (existing.bytes?.byteLength || 0) : 0;
    const needed = bytes.byteLength - existingSize;
    const avail = r.totalBytes - this._usedBytes(r);
    if (needed > avail) {
      const err = new Error('Insufficient storage space');
      err.code = 'ENOSPC';
      throw err;
    }

    const { parent } = splitRelativePath(norm);
    if (parent) await this._ensureDir(r, parent);

    const parsedMeta = extractMetadataFromBytes(norm, bytes.slice(0, 65536), bytes.byteLength);
    r.entries.set(norm, {
      isDirectory: false,
      bytes,
      createdAt: opts.createdAt || existing?.createdAt || Date.now(),
      modifiedAt: opts.modifiedAt || Date.now(),
      metadata: { ...parsedMeta, ...(opts.metadata || {}) },
    });
    return this.stat(rootId, norm);
  }

  async readFileBytes(rootId, relPath) {
    const r = this._getRoot(rootId);
    const norm = normalizeRelativePath(relPath);
    const raw = r.entries.get(norm);
    if (!raw || raw.isDirectory) throw new Error(`File not found: ${norm}`);
    return raw.bytes;
  }

  async readTextSlice(rootId, relPath, start = 0, length = 65536) {
    const bytes = await this.readFileBytes(rootId, relPath);
    return new TextDecoder().decode(bytes.slice(start, start + length));
  }

  async rename(rootId, relPath, newName) {
    const r = this._getRoot(rootId, true);
    const norm = normalizeRelativePath(relPath);
    const raw = r.entries.get(norm);
    if (!raw) throw new Error(`Entry not found: ${norm}`);
    const { parent } = splitRelativePath(norm);
    const newPath = joinRelativePath(parent, newName);
    if (r.entries.has(newPath)) throw new Error(`Target already exists: ${newPath}`);

    r.entries.delete(norm);
    r.entries.set(newPath, raw);

    if (raw.isDirectory) {
      const prefix = `${norm}/`;
      for (const [k, v] of [...r.entries.entries()]) {
        if (k.startsWith(prefix)) {
          r.entries.delete(k);
          r.entries.set(`${newPath}/${k.slice(prefix.length)}`, v);
        }
      }
    }
    return this.stat(rootId, newPath);
  }

  async copyFile(srcRootId, srcPath, dstRootId, dstPath, opts = {}) {
    const targetAdapter = opts.targetAdapter || this;
    const srcStat = await this.stat(srcRootId, srcPath);
    const bytes = await this.readFileBytes(srcRootId, srcPath);
    await targetAdapter.writeFile(dstRootId, dstPath, new Uint8Array(bytes), {
      createdAt: srcStat.createdAt,
      modifiedAt: srcStat.modifiedAt,
      metadata: srcStat.metadata,
    });
    if (opts.onProgress) opts.onProgress(bytes.byteLength);
  }

  async moveFile(srcRootId, srcPath, dstRootId, dstPath, opts = {}) {
    await this.copyFile(srcRootId, srcPath, dstRootId, dstPath, opts);
    await this.deleteEntry(srcRootId, srcPath, { recursive: false });
  }

  async deleteEntry(rootId, relPath, { recursive = false } = {}) {
    const r = this._getRoot(rootId, true);
    const norm = normalizeRelativePath(relPath);
    const raw = r.entries.get(norm);
    if (!raw) throw new Error(`Not found: ${norm}`);
    if (raw.isDirectory) {
      const prefix = `${norm}/`;
      const children = [...r.entries.keys()].filter((k) => k.startsWith(prefix));
      if (children.length > 0 && !recursive) {
        throw new Error('Directory not empty');
      }
      for (const c of children) r.entries.delete(c);
    }
    r.entries.delete(norm);
  }

  async computeHash(rootId, relPath, { mode = 'full' } = {}) {
    const bytes = await this.readFileBytes(rootId, relPath);
    if (mode === 'partial' && bytes.byteLength > 192 * 1024) {
      const head = bytes.slice(0, 65536);
      const midStart = Math.floor(bytes.byteLength / 2) - 32768;
      const mid = bytes.slice(midStart, midStart + 65536);
      const tail = bytes.slice(bytes.byteLength - 65536);
      const combined = new Uint8Array(head.length + mid.length + tail.length);
      combined.set(head, 0);
      combined.set(mid, head.length);
      combined.set(tail, head.length + mid.length);
      return sha256Hex(combined);
    }
    return sha256Hex(bytes);
  }
}
