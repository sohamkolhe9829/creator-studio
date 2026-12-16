/**
 * Desktop Local Server & Optional Remote Mode Adapter (Mode C & D).
 * Communicates with platform/desktop/server.mjs over HTTP + streaming.
 */

import { normalizeRelativePath } from '../core/security.js';
import { createCapabilities } from './fsAdapter.js';

export class DesktopHTTPAdapter {
  constructor({ baseUrl = '', authToken = '' } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.authToken = authToken;
    this.capabilities = createCapabilities({
      mode: 'desktop_server',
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
      canRevealInOS: true,
      supportsPersistentPermissions: true,
      supportsBackgroundTransfers: true,
    });
  }

  async _fetch(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (this.authToken) headers['X-Creator-Token'] = this.authToken;
    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...options, headers });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j.error) msg = j.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res;
  }

  async getRoots() {
    const res = await this._fetch('/api/roots');
    return res.json();
  }

  async addRoot(dirPath, label) {
    const res = await this._fetch('/api/roots', {
      method: 'POST',
      body: JSON.stringify({ path: dirPath, label }),
    });
    return res.json();
  }

  async pickNativeRoot() {
    const res = await this._fetch('/api/pick-root', { method: 'POST' });
    return res.json();
  }

  async getStorageInfo(rootId) {
    const res = await this._fetch(`/api/storage?rootId=${encodeURIComponent(rootId)}`);
    return res.json();
  }

  async listDirectory(rootId, dirPath = '') {
    const norm = normalizeRelativePath(dirPath);
    const res = await this._fetch(`/api/list?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(norm)}`);
    return res.json();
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
    const norm = normalizeRelativePath(relPath);
    const res = await this._fetch(`/api/stat?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(norm)}`);
    const data = await res.json();
    return Boolean(data.exists);
  }

  async stat(rootId, relPath) {
    const norm = normalizeRelativePath(relPath);
    const res = await this._fetch(`/api/stat?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(norm)}`);
    const data = await res.json();
    return data.exists ? data.entry : null;
  }

  getStreamUrl(rootId, relPath) {
    const norm = normalizeRelativePath(relPath);
    const tokenParam = this.authToken ? `&token=${encodeURIComponent(this.authToken)}` : '';
    return `${this.baseUrl}/api/file?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(norm)}${tokenParam}`;
  }

  async getFileBlob(rootId, relPath) {
    const res = await this._fetch(`/api/file?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(normalizeRelativePath(relPath))}`);
    return res.blob();
  }

  async readTextSlice(rootId, relPath, start = 0, length = 65536) {
    const norm = normalizeRelativePath(relPath);
    const res = await this._fetch(`/api/file?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(norm)}`, {
      headers: { Range: `bytes=${start}-${start + length - 1}` },
    });
    return res.text();
  }

  async createDirectory(rootId, relPath) {
    const res = await this._fetch('/api/mkdir', {
      method: 'POST',
      body: JSON.stringify({ rootId, path: normalizeRelativePath(relPath) }),
    });
    return res.json();
  }

  async writeFile(rootId, relPath, content) {
    const res = await this._fetch(`/api/file?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(normalizeRelativePath(relPath))}`, {
      method: 'PUT',
      body: content,
    });
    return res.json();
  }

  async rename(rootId, relPath, newName) {
    const res = await this._fetch('/api/rename', {
      method: 'POST',
      body: JSON.stringify({ rootId, path: normalizeRelativePath(relPath), newName }),
    });
    return res.json();
  }

  async copyFile(srcRootId, srcPath, dstRootId, dstPath, opts = {}) {
    await this._fetch('/api/copy', {
      method: 'POST',
      body: JSON.stringify({
        srcRootId,
        srcPath: normalizeRelativePath(srcPath),
        dstRootId,
        dstPath: normalizeRelativePath(dstPath),
        overwrite: Boolean(opts.overwrite),
      }),
    });
  }

  async moveFile(srcRootId, srcPath, dstRootId, dstPath, opts = {}) {
    await this._fetch('/api/move', {
      method: 'POST',
      body: JSON.stringify({
        srcRootId,
        srcPath: normalizeRelativePath(srcPath),
        dstRootId,
        dstPath: normalizeRelativePath(dstPath),
        overwrite: Boolean(opts.overwrite),
      }),
    });
  }

  async deleteEntry(rootId, relPath, { recursive = false } = {}) {
    await this._fetch('/api/delete', {
      method: 'POST',
      body: JSON.stringify({ rootId, path: normalizeRelativePath(relPath), recursive }),
    });
  }

  async computeHash(rootId, relPath, { mode = 'full' } = {}) {
    const res = await this._fetch(`/api/hash?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(normalizeRelativePath(relPath))}&mode=${mode}`);
    const data = await res.json();
    return data.sha256;
  }

  async revealInOS(rootId, relPath) {
    await this._fetch('/api/reveal', {
      method: 'POST',
      body: JSON.stringify({ rootId, path: normalizeRelativePath(relPath) }),
    });
  }
}
