/**
 * Native Android SAF Adapter (Mode B).
 * Bridges to window.CreatorStudioNative (@JavascriptInterface) backed by Android
 * Storage Access Framework (ACTION_OPEN_DOCUMENT_TREE + DocumentFile + persisted URI permissions).
 */

import { classifyFile } from '../core/metadataExtractor.js';
import { normalizeRelativePath, splitRelativePath } from '../core/security.js';
import { createCapabilities } from './fsAdapter.js';

export class AndroidSAFAdapter {
  constructor() {
    this.bridge = typeof window !== 'undefined' ? window.CreatorStudioNative : null;
    this.capabilities = createCapabilities({
      mode: 'android_saf',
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
      supportsPersistentPermissions: true,
      supportsBackgroundTransfers: true,
    });
  }

  _call(method, ...args) {
    if (!this.bridge || typeof this.bridge[method] !== 'function') {
      throw new Error(`Android native bridge method not available: ${method}`);
    }
    const raw = this.bridge[method](...args);
    if (typeof raw === 'string') {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.error) throw new Error(parsed.error);
      return parsed;
    }
    return raw;
  }

  async pickDirectory() {
    // Triggers native ACTION_OPEN_DOCUMENT_TREE; Android calls back window.__onAndroidRootPicked
    return new Promise((resolve, reject) => {
      window.__onAndroidRootPicked = (jsonStr) => {
        try {
          const data = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
          if (data.error) reject(new Error(data.error));
          else resolve(data);
        } catch (e) {
          reject(e);
        }
      };
      this.bridge.pickDirectory();
    });
  }

  async getRoots() {
    return this._call('getRoots');
  }

  async getStorageInfo(rootId) {
    return this._call('getStorageInfo', rootId);
  }

  async listDirectory(rootId, dirPath = '') {
    const norm = normalizeRelativePath(dirPath);
    const items = this._call('listDirectory', rootId, norm);
    return items.map((item) => {
      const cls = classifyFile(item.name, item.isDirectory);
      const { parent } = splitRelativePath(item.relativePath);
      return {
        id: `${rootId}::${item.relativePath}`,
        rootId,
        name: item.name,
        relativePath: item.relativePath,
        parentPath: parent,
        isDirectory: item.isDirectory,
        size: item.size ?? 0,
        createdAt: item.modifiedAt ?? null,
        modifiedAt: item.modifiedAt ?? null,
        hidden: item.name.startsWith('.'),
        permissions: item.canWrite ? 'rw-' : 'r--',
        category: cls.category,
        mimeType: item.mimeType || cls.mimeType,
        extension: cls.extension,
        contentUri: item.contentUri || null,
        metadata: item.metadata || {},
      };
    });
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
    return Boolean(this._call('exists', rootId, normalizeRelativePath(relPath)));
  }

  async stat(rootId, relPath) {
    const res = this._call('stat', rootId, normalizeRelativePath(relPath));
    return res && res.exists ? res.entry : null;
  }

  async createDirectory(rootId, relPath) {
    return this._call('createDirectory', rootId, normalizeRelativePath(relPath));
  }

  async writeFile(rootId, relPath, content) {
    const str = typeof content === 'string' ? content : new TextDecoder().decode(content);
    return this._call('writeTextFile', rootId, normalizeRelativePath(relPath), str);
  }

  async readTextSlice(rootId, relPath, start = 0, length = 65536) {
    const res = this._call('readTextSlice', rootId, normalizeRelativePath(relPath), start, length);
    return res.text || '';
  }

  async rename(rootId, relPath, newName) {
    return this._call('rename', rootId, normalizeRelativePath(relPath), newName);
  }

  async copyFile(srcRootId, srcPath, dstRootId, dstPath) {
    return this._call('copyFile', srcRootId, normalizeRelativePath(srcPath), dstRootId, normalizeRelativePath(dstPath));
  }

  async moveFile(srcRootId, srcPath, dstRootId, dstPath) {
    return this._call('moveFile', srcRootId, normalizeRelativePath(srcPath), dstRootId, normalizeRelativePath(dstPath));
  }

  async deleteEntry(rootId, relPath, { recursive = false } = {}) {
    return this._call('deleteEntry', rootId, normalizeRelativePath(relPath), Boolean(recursive));
  }

  async computeHash(rootId, relPath, { mode = 'full' } = {}) {
    const res = this._call('computeHash', rootId, normalizeRelativePath(relPath), mode);
    return res.sha256;
  }

  getStreamUrl(rootId, relPath) {
    const res = this._call('getContentUri', rootId, normalizeRelativePath(relPath));
    return res.uri;
  }
}
