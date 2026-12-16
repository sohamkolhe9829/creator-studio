/**
 * Browser File System Adapter (Mode A — Standalone HTML).
 * Uses File System Access API (showDirectoryPicker) when available,
 * and falls back to <input type="file" webkitdirectory> (strictly read-only) when not.
 * Never simulates writes on unsupported environments.
 */

import { classifyFile, extractMetadataFromBytes } from '../core/metadataExtractor.js';
import { normalizeRelativePath, splitRelativePath } from '../core/security.js';
import { createCapabilities } from './fsAdapter.js';

const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB streaming chunks

export class BrowserFSAdapter {
  constructor() {
    this.roots = new Map(); // rootId -> { kind: 'fsa'|'webkit', handle?, filesMap?, label, readOnly }
    this._rootCounter = 1;
    this.hasFSA = typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
    this.capabilities = createCapabilities(
      this.hasFSA
        ? {
            mode: 'browser_fs_access',
            canPickDirectory: true,
            canRead: true,
            canWrite: true,
            canDelete: true,
            canMove: true,
            canRename: true,
            canCreateFolder: true,
            canStream: true,
            canComputeHash: typeof crypto !== 'undefined' && !!crypto.subtle,
            canGetStorageInfo: !!(navigator?.storage?.estimate),
          }
        : {
            mode: 'browser_webkitdirectory',
            canPickDirectory: true,
            canRead: true,
            canWrite: false,
            canDelete: false,
            canMove: false,
            canRename: false,
            canCreateFolder: false,
            canStream: false,
            canComputeHash: typeof crypto !== 'undefined' && !!crypto.subtle,
            canGetStorageInfo: false,
          }
    );
  }

  async pickDirectory({ mode = 'readwrite' } = {}) {
    if (this.hasFSA) {
      try {
        let handle;
        try {
          handle = await window.showDirectoryPicker({ mode });
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          if (mode === 'readwrite') {
            handle = await window.showDirectoryPicker({ mode: 'read' });
          } else {
            throw err;
          }
        }
        const perm = await handle.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
        const readOnly = perm !== 'granted';
        const rootId = `fsa_${this._rootCounter++}`;
        this.roots.set(rootId, {
          rootId,
          kind: 'fsa',
          handle,
          label: handle.name,
          readOnly,
          connected: true,
        });
        return { rootId, label: handle.name, readOnly };
      } catch (err) {
        if (err?.name === 'AbortError') {
          throw new Error('Directory selection was cancelled');
        }
        if (err?.name === 'SecurityError') {
          throw new Error(`Browser blocked access to this folder (${err.message}). Try selecting a subfolder inside the SSD, or use the Desktop Server / Android APK.`);
        }
        // Fall through to webkitdirectory fallback
      }
    }

    const isAndroidBrowser = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');

    // Fallback: <input type="file" webkitdirectory> attached to DOM
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.webkitdirectory = true;
      input.multiple = true;
      input.style.display = 'none';
      document.body.appendChild(input);

      let settled = false;
      const cleanup = () => {
        if (input.parentNode) input.parentNode.removeChild(input);
      };

      input.oncancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (isAndroidBrowser) {
          reject(new Error('Android mobile browsers restrict folder/USB-C SSD access. Please install and open CreatorStudio-debug.apk for full USB-C SSD access.'));
        } else {
          reject(new Error('Directory selection was cancelled'));
        }
      };

      input.onchange = () => {
        if (settled) return;
        settled = true;
        const files = Array.from(input.files || []);
        cleanup();
        if (!files.length) {
          reject(new Error(isAndroidBrowser
            ? 'Android mobile browsers do not support folder selection via webkitdirectory. Please install CreatorStudio-debug.apk for USB-C SSD access.'
            : 'Selected folder is empty or browser did not return files'));
          return;
        }
        const rootName = (files[0].webkitRelativePath || 'Selected Folder').split('/')[0];
        const rootId = `wk_${this._rootCounter++}`;
        const tree = new Map();
        for (const f of files) {
          const rel = f.webkitRelativePath ? f.webkitRelativePath.split('/').slice(1).join('/') : f.name;
          if (!rel) continue;
          const parts = rel.split('/');
          let cur = '';
          for (let i = 0; i < parts.length - 1; i++) {
            cur = cur ? `${cur}/${parts[i]}` : parts[i];
            if (!tree.has(cur)) {
              tree.set(cur, { isDirectory: true, name: parts[i], relativePath: cur });
            }
          }
          tree.set(rel, { isDirectory: false, file: f, name: f.name, relativePath: rel });
        }
        this.roots.set(rootId, {
          rootId,
          kind: 'webkit',
          tree,
          label: rootName,
          readOnly: true,
          connected: true,
        });
        resolve({ rootId, label: rootName, readOnly: true });
      };
      input.click();
    });
  }

  async getRoots() {
    return [...this.roots.values()].map((r) => ({
      rootId: r.rootId,
      label: r.label,
      readOnly: r.readOnly,
      connected: r.connected,
    }));
  }

  async getStorageInfo() {
    if (navigator?.storage?.estimate) {
      const est = await navigator.storage.estimate();
      return { totalBytes: est.quota ?? null, usedBytes: est.usage ?? null, availableBytes: est.quota && est.usage ? est.quota - est.usage : null };
    }
    return { totalBytes: null, usedBytes: null, availableBytes: null };
  }

  async _resolveFsaHandle(root, relPath, { createDir = false } = {}) {
    const norm = normalizeRelativePath(relPath);
    if (!norm) return { dirHandle: root.handle, name: '', isRoot: true };
    const parts = norm.split('/');
    let dir = root.handle;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i], { create: createDir });
    }
    return { dirHandle: dir, name: parts[parts.length - 1], isRoot: false };
  }

  async _getFsaEntryHandle(root, relPath) {
    const { dirHandle, name, isRoot } = await this._resolveFsaHandle(root, relPath);
    if (isRoot) return { handle: dirHandle, isDirectory: true };
    try {
      const fh = await dirHandle.getFileHandle(name);
      return { handle: fh, isDirectory: false };
    } catch {
      const dh = await dirHandle.getDirectoryHandle(name);
      return { handle: dh, isDirectory: true };
    }
  }

  async _buildEntryFromFile(rootId, relPath, file, readMeta = true) {
    const { parent, name } = splitRelativePath(relPath);
    const cls = classifyFile(name, false);
    let metadata = {};
    if (readMeta && ['image', 'video', 'audio'].includes(cls.category)) {
      try {
        const slice = await file.slice(0, 65536).arrayBuffer();
        metadata = extractMetadataFromBytes(name, new Uint8Array(slice), file.size);
      } catch {
        // leave metadata empty if unreadable
      }
    }
    return {
      id: `${rootId}::${relPath}`,
      rootId,
      name,
      relativePath: relPath,
      parentPath: parent,
      isDirectory: false,
      size: file.size,
      createdAt: file.lastModified,
      modifiedAt: file.lastModified,
      accessedAt: null,
      hidden: name.startsWith('.'),
      permissions: this.roots.get(rootId)?.readOnly ? 'r--' : 'rw-',
      category: cls.category,
      mimeType: file.type || cls.mimeType,
      extension: cls.extension,
      metadata,
    };
  }

  async listDirectory(rootId, dirPath = '') {
    const r = this.roots.get(rootId);
    if (!r) throw new Error(`Root not found: ${rootId}`);
    const normDir = normalizeRelativePath(dirPath);

    if (r.kind === 'webkit') {
      const out = [];
      for (const [rel, node] of r.tree.entries()) {
        const { parent } = splitRelativePath(rel);
        if (parent === normDir) {
          if (node.isDirectory) {
            const cls = classifyFile(node.name, true);
            out.push({
              id: `${rootId}::${rel}`,
              rootId,
              name: node.name,
              relativePath: rel,
              parentPath: parent,
              isDirectory: true,
              size: 0,
              createdAt: null,
              modifiedAt: null,
              hidden: node.name.startsWith('.'),
              category: cls.category,
              mimeType: cls.mimeType,
              extension: '',
              metadata: {},
            });
          } else {
            out.push(await this._buildEntryFromFile(rootId, rel, node.file, false));
          }
        }
      }
      return out;
    }

    const { handle } = await this._getFsaEntryHandle(r, normDir);
    const entries = [];
    for await (const [name, childHandle] of handle.entries()) {
      const childRel = normDir ? `${normDir}/${name}` : name;
      if (childHandle.kind === 'directory') {
        const cls = classifyFile(name, true);
        entries.push({
          id: `${rootId}::${childRel}`,
          rootId,
          name,
          relativePath: childRel,
          parentPath: normDir,
          isDirectory: true,
          size: 0,
          createdAt: null,
          modifiedAt: null,
          hidden: name.startsWith('.'),
          permissions: r.readOnly ? 'r--' : 'rw-',
          category: cls.category,
          mimeType: cls.mimeType,
          extension: '',
          metadata: {},
        });
      } else {
        const file = await childHandle.getFile();
        entries.push(await this._buildEntryFromFile(rootId, childRel, file, false));
      }
    }
    return entries;
  }

  async walkDirectory(rootId, startPath = '', { recursive = true, maxDepth = Infinity, signal = null, onEntry, onError } = {}) {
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
          await walk(entry.relativePath, depth + 1);
        }
      }
    };
    await walk(normalizeRelativePath(startPath), 0);
  }

  async exists(rootId, relPath) {
    const r = this.roots.get(rootId);
    if (!r) return false;
    const norm = normalizeRelativePath(relPath);
    if (!norm) return true;
    if (r.kind === 'webkit') return r.tree.has(norm);
    try {
      await this._getFsaEntryHandle(r, norm);
      return true;
    } catch {
      return false;
    }
  }

  async stat(rootId, relPath) {
    const r = this.roots.get(rootId);
    const norm = normalizeRelativePath(relPath);
    if (r.kind === 'webkit') {
      const node = r.tree.get(norm);
      if (!node) return null;
      if (node.isDirectory) return { name: node.name, relativePath: norm, isDirectory: true, size: 0 };
      return this._buildEntryFromFile(rootId, norm, node.file, false);
    }
    try {
      const { handle, isDirectory } = await this._getFsaEntryHandle(r, norm);
      if (isDirectory) return { name: handle.name, relativePath: norm, isDirectory: true, size: 0 };
      const file = await handle.getFile();
      return this._buildEntryFromFile(rootId, norm, file, false);
    } catch {
      return null;
    }
  }

  async getFileBlob(rootId, relPath) {
    const r = this.roots.get(rootId);
    const norm = normalizeRelativePath(relPath);
    if (r.kind === 'webkit') {
      const node = r.tree.get(norm);
      if (!node || node.isDirectory) throw new Error('File not found');
      return node.file;
    }
    const { handle, isDirectory } = await this._getFsaEntryHandle(r, norm);
    if (isDirectory) throw new Error('Cannot read directory as file');
    return handle.getFile();
  }

  async readTextSlice(rootId, relPath, start = 0, length = 65536) {
    const file = await this.getFileBlob(rootId, relPath);
    const buf = await file.slice(start, start + length).arrayBuffer();
    return new TextDecoder().decode(buf);
  }

  _requireWrite(root) {
    if (root.kind !== 'fsa' || root.readOnly) {
      throw new Error('Write operations are not supported in read-only or webkitdirectory mode.');
    }
  }

  async createDirectory(rootId, relPath) {
    const r = this.roots.get(rootId);
    this._requireWrite(r);
    const norm = normalizeRelativePath(relPath);
    const parts = norm.split('/');
    let dir = r.handle;
    for (const p of parts) {
      dir = await dir.getDirectoryHandle(p, { create: true });
    }
    return this.stat(rootId, norm);
  }

  async writeFile(rootId, relPath, content) {
    const r = this.roots.get(rootId);
    this._requireWrite(r);
    const { dirHandle, name } = await this._resolveFsaHandle(r, relPath, { createDir: true });
    const fh = await dirHandle.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    await writable.write(content);
    await writable.close();
    return this.stat(rootId, relPath);
  }

  async copyFile(srcRootId, srcPath, dstRootId, dstPath, opts = {}) {
    const dstRoot = this.roots.get(dstRootId);
    this._requireWrite(dstRoot);
    const srcFile = await this.getFileBlob(srcRootId, srcPath);
    const { dirHandle, name } = await this._resolveFsaHandle(dstRoot, dstPath, { createDir: true });
    const fh = await dirHandle.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();

    // Stream in 2MB chunks so 4GB+ videos never exhaust RAM
    let offset = 0;
    while (offset < srcFile.size) {
      const chunk = srcFile.slice(offset, offset + CHUNK_SIZE);
      await writable.write(chunk);
      offset += chunk.size;
      if (opts.onProgress) opts.onProgress(chunk.size);
    }
    await writable.close();
  }

  async rename(rootId, relPath, newName) {
    const r = this.roots.get(rootId);
    this._requireWrite(r);
    const { handle, isDirectory } = await this._getFsaEntryHandle(r, relPath);
    if (!isDirectory && typeof handle.move === 'function') {
      await handle.move(newName);
      const { parent } = splitRelativePath(relPath);
      return this.stat(rootId, parent ? `${parent}/${newName}` : newName);
    }
    if (!isDirectory) {
      const { parent } = splitRelativePath(relPath);
      const newPath = parent ? `${parent}/${newName}` : newName;
      await this.copyFile(rootId, relPath, rootId, newPath);
      await this.deleteEntry(rootId, relPath);
      return this.stat(rootId, newPath);
    }
    throw new Error('Directory rename is not supported by the browser File System Access API.');
  }

  async deleteEntry(rootId, relPath, { recursive = false } = {}) {
    const r = this.roots.get(rootId);
    this._requireWrite(r);
    const { dirHandle, name } = await this._resolveFsaHandle(r, relPath);
    await dirHandle.removeEntry(name, { recursive });
  }

  async computeHash(rootId, relPath, { mode = 'full' } = {}) {
    const file = await this.getFileBlob(rootId, relPath);
    let buffer;
    if (mode === 'partial' && file.size > 192 * 1024) {
      const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
      const midStart = Math.floor(file.size / 2) - 32768;
      const mid = new Uint8Array(await file.slice(midStart, midStart + 65536).arrayBuffer());
      const tail = new Uint8Array(await file.slice(file.size - 65536).arrayBuffer());
      const combined = new Uint8Array(head.length + mid.length + tail.length);
      combined.set(head, 0);
      combined.set(mid, head.length);
      combined.set(tail, head.length + mid.length);
      buffer = combined.buffer;
    } else {
      buffer = await file.arrayBuffer();
    }
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
}
