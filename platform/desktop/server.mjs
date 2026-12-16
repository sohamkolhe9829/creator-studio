/**
 * Universal File & Creator Studio — Desktop Local Server (Mode C) & Optional Remote Mode (Mode D).
 * Zero external dependencies. Streams large files without buffering in RAM.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

import { normalizeRelativePath, sanitizeFilename, SecurityError } from '../../app/core/security.js';
import { classifyFile, extractMetadataFromBytes } from '../../app/core/metadataExtractor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../..');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function createDesktopServer({
  initialRoots = [],
  remoteEnabled = false,
  authToken = remoteEnabled ? crypto.randomBytes(16).toString('hex') : null,
} = {}) {
  const roots = new Map();
  let rootCounter = 1;

  const registerRoot = (dirPath, label) => {
    const resolved = fs.realpathSync(path.resolve(dirPath));
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) throw new Error('Authorized root must be a directory');
    for (const r of roots.values()) {
      if (r.realPath === resolved) return r;
    }
    const rootId = `desk_${rootCounter++}`;
    const entry = {
      rootId,
      label: label || path.basename(resolved) || resolved,
      realPath: resolved,
      readOnly: false,
      connected: true,
    };
    roots.set(rootId, entry);
    return entry;
  };

  for (const r of initialRoots) {
    try { registerRoot(r); } catch { /* skip missing initial root */ }
  }

  const resolveSafePath = (rootId, relPath) => {
    const root = roots.get(rootId);
    if (!root) throw new SecurityError(`Unauthorized root: ${rootId}`, 'UNAUTHORIZED_ROOT');
    const norm = normalizeRelativePath(relPath);
    const full = norm ? path.resolve(root.realPath, norm) : root.realPath;
    if (full !== root.realPath && !full.startsWith(root.realPath + path.sep)) {
      throw new SecurityError('Path escapes authorized root', 'PATH_TRAVERSAL');
    }
    return { root, norm, full };
  };

  const readJsonBody = (req) => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 2 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });

  const buildEntry = async (rootId, normRel, fullPath) => {
    const st = await fsp.lstat(fullPath);
    const isDir = st.isDirectory();
    const name = path.basename(fullPath);
    const cls = classifyFile(name, isDir);
    let metadata = {};
    if (!isDir && ['image', 'video', 'audio'].includes(cls.category)) {
      try {
        const fh = await fsp.open(fullPath, 'r');
        const buf = Buffer.alloc(Math.min(65536, st.size));
        await fh.read(buf, 0, buf.length, 0);
        await fh.close();
        metadata = extractMetadataFromBytes(name, new Uint8Array(buf), st.size);
      } catch { /* ignore unreadable header */ }
    }
    const parentPath = normRel.includes('/') ? normRel.slice(0, normRel.lastIndexOf('/')) : '';
    return {
      id: `${rootId}::${normRel}`,
      rootId,
      name,
      relativePath: normRel,
      parentPath,
      isDirectory: isDir,
      size: isDir ? 0 : st.size,
      createdAt: st.birthtimeMs || st.ctimeMs,
      modifiedAt: st.mtimeMs,
      accessedAt: st.atimeMs,
      hidden: name.startsWith('.'),
      permissions: (st.mode & 0o200) ? 'rw-' : 'r--',
      category: cls.category,
      mimeType: cls.mimeType,
      extension: cls.extension,
      metadata,
    };
  };

  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, mode: 'desktop_server', remoteEnabled });
    }

    if (pathname.startsWith('/api/')) {
      if (authToken) {
        const provided = req.headers['x-creator-token'] || url.searchParams.get('token');
        if (provided !== authToken) {
          return sendJson(res, 401, { error: 'Invalid or missing pairing token' });
        }
      }

      try {
        if (pathname === '/api/roots' && req.method === 'GET') {
          return sendJson(res, 200, [...roots.values()].map(({ rootId, label, readOnly, connected }) => ({ rootId, label, readOnly, connected })));
        }

        if (pathname === '/api/roots' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const added = registerRoot(body.path, body.label);
          return sendJson(res, 200, { rootId: added.rootId, label: added.label, readOnly: added.readOnly });
        }

        if (pathname === '/api/pick-root' && req.method === 'POST') {
          if (process.platform !== 'darwin') {
            return sendJson(res, 501, { error: 'Native picker only implemented for macOS; enter path manually.' });
          }
          const pickedPath = await new Promise((resolve, reject) => {
            execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "Select Folder or External SSD")'], (err, stdout) => {
              if (err) reject(new Error('Folder selection cancelled'));
              else resolve(stdout.trim());
            });
          });
          const added = registerRoot(pickedPath);
          return sendJson(res, 200, { rootId: added.rootId, label: added.label, readOnly: added.readOnly });
        }

        if (pathname === '/api/storage' && req.method === 'GET') {
          const { full } = resolveSafePath(url.searchParams.get('rootId'), '');
          const sf = await fsp.statfs(full);
          const totalBytes = sf.blocks * sf.bsize;
          const availableBytes = sf.bavail * sf.bsize;
          return sendJson(res, 200, { totalBytes, availableBytes, usedBytes: totalBytes - availableBytes });
        }

        if (pathname === '/api/list' && req.method === 'GET') {
          const rootId = url.searchParams.get('rootId');
          const rel = url.searchParams.get('path') || '';
          const { norm, full } = resolveSafePath(rootId, rel);
          const names = await fsp.readdir(full);
          const entries = [];
          for (const n of names) {
            const childRel = norm ? `${norm}/${n}` : n;
            const childFull = path.join(full, n);
            try { entries.push(await buildEntry(rootId, childRel, childFull)); } catch { /* skip broken */ }
          }
          return sendJson(res, 200, entries);
        }

        if (pathname === '/api/stat' && req.method === 'GET') {
          const rootId = url.searchParams.get('rootId');
          const rel = url.searchParams.get('path') || '';
          const { norm, full } = resolveSafePath(rootId, rel);
          if (!fs.existsSync(full)) return sendJson(res, 200, { exists: false });
          return sendJson(res, 200, { exists: true, entry: await buildEntry(rootId, norm, full) });
        }

        if (pathname === '/api/file' && req.method === 'GET') {
          const rootId = url.searchParams.get('rootId');
          const rel = url.searchParams.get('path') || '';
          const { full } = resolveSafePath(rootId, rel);
          const st = await fsp.stat(full);
          const cls = classifyFile(full, false);
          const range = req.headers.range;
          if (range) {
            const m = /bytes=(\d+)-(\d*)/.exec(range);
            const start = m ? Number(m[1]) : 0;
            const end = m && m[2] ? Math.min(st.size - 1, Number(m[2])) : st.size - 1;
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${st.size}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': end - start + 1,
              'Content-Type': cls.mimeType,
            });
            fs.createReadStream(full, { start, end }).pipe(res);
          } else {
            res.writeHead(200, {
              'Content-Length': st.size,
              'Accept-Ranges': 'bytes',
              'Content-Type': cls.mimeType,
            });
            fs.createReadStream(full).pipe(res);
          }
          return;
        }

        if (pathname === '/api/file' && req.method === 'PUT') {
          const rootId = url.searchParams.get('rootId');
          const rel = url.searchParams.get('path') || '';
          const { norm, full } = resolveSafePath(rootId, rel);
          await fsp.mkdir(path.dirname(full), { recursive: true });
          const tmp = `${full}.cs_tmp_${Date.now()}`;
          await new Promise((resolve, reject) => {
            const ws = fs.createWriteStream(tmp);
            req.pipe(ws);
            ws.on('finish', resolve);
            ws.on('error', reject);
          });
          await fsp.rename(tmp, full);
          return sendJson(res, 200, await buildEntry(rootId, norm, full));
        }

        if (pathname === '/api/mkdir' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const { norm, full } = resolveSafePath(body.rootId, body.path);
          await fsp.mkdir(full, { recursive: true });
          return sendJson(res, 200, await buildEntry(body.rootId, norm, full));
        }

        if (pathname === '/api/rename' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const cleanName = sanitizeFilename(body.newName);
          const { norm, full } = resolveSafePath(body.rootId, body.path);
          const newFull = path.join(path.dirname(full), cleanName);
          if (fs.existsSync(newFull)) return sendJson(res, 409, { error: 'Target already exists' });
          await fsp.rename(full, newFull);
          const parent = norm.includes('/') ? norm.slice(0, norm.lastIndexOf('/')) : '';
          const newNorm = parent ? `${parent}/${cleanName}` : cleanName;
          return sendJson(res, 200, await buildEntry(body.rootId, newNorm, newFull));
        }

        if ((pathname === '/api/copy' || pathname === '/api/move') && req.method === 'POST') {
          const body = await readJsonBody(req);
          const src = resolveSafePath(body.srcRootId, body.srcPath);
          const dst = resolveSafePath(body.dstRootId, body.dstPath);
          await fsp.mkdir(path.dirname(dst.full), { recursive: true });
          const tmp = `${dst.full}.cs_tmp_${Date.now()}`;
          await fsp.copyFile(src.full, tmp);
          await fsp.rename(tmp, dst.full);
          if (pathname === '/api/move') {
            await fsp.unlink(src.full);
          }
          return sendJson(res, 200, { ok: true });
        }

        if (pathname === '/api/delete' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const { full } = resolveSafePath(body.rootId, body.path);
          await fsp.rm(full, { recursive: Boolean(body.recursive), force: false });
          return sendJson(res, 200, { ok: true });
        }

        if (pathname === '/api/hash' && req.method === 'GET') {
          const rootId = url.searchParams.get('rootId');
          const rel = url.searchParams.get('path') || '';
          const mode = url.searchParams.get('mode') || 'full';
          const { full } = resolveSafePath(rootId, rel);
          const hash = crypto.createHash('sha256');
          if (mode === 'partial') {
            const st = await fsp.stat(full);
            if (st.size > 192 * 1024) {
              const fh = await fsp.open(full, 'r');
              const buf = Buffer.alloc(65536);
              for (const pos of [0, Math.floor(st.size / 2) - 32768, st.size - 65536]) {
                const { bytesRead } = await fh.read(buf, 0, 65536, pos);
                hash.update(buf.subarray(0, bytesRead));
              }
              await fh.close();
              return sendJson(res, 200, { sha256: hash.digest('hex') });
            }
          }
          await new Promise((resolve, reject) => {
            const rs = fs.createReadStream(full);
            rs.on('data', (chunk) => hash.update(chunk));
            rs.on('end', resolve);
            rs.on('error', reject);
          });
          return sendJson(res, 200, { sha256: hash.digest('hex') });
        }

        if (pathname === '/api/reveal' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const { full } = resolveSafePath(body.rootId, body.path);
          if (process.platform === 'darwin') execFile('open', ['-R', full]);
          else if (process.platform === 'win32') execFile('explorer', [`/select,${full}`]);
          else execFile('xdg-open', [path.dirname(full)]);
          return sendJson(res, 200, { ok: true });
        }

        return sendJson(res, 404, { error: 'Unknown API endpoint' });
      } catch (err) {
        const status = err instanceof SecurityError ? 403 : 400;
        return sendJson(res, status, { error: err.message, code: err.code });
      }
    }

    // Serve static frontend files
    const reqPath = pathname === '/' ? '/index.html' : pathname;
    const safeStatic = path.resolve(APP_ROOT, '.' + reqPath);
    if (!safeStatic.startsWith(APP_ROOT + path.sep) && safeStatic !== APP_ROOT) {
      res.writeHead(403); return res.end('Forbidden');
    }
    try {
      const st = await fsp.stat(safeStatic);
      if (st.isFile()) {
        const ext = path.extname(safeStatic);
        res.writeHead(200, { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(safeStatic).pipe(res);
        return;
      }
    } catch { /* fall through */ }
    res.writeHead(404);
    res.end('Not found');
  });

  return { server, roots, registerRoot, authToken };
}

// CLI entrypoint when executed directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const remoteEnabled = args.includes('--remote');
  const portIdx = args.indexOf('--port');
  const port = portIdx !== -1 ? Number(args[portIdx + 1]) : 4173;
  const host = remoteEnabled ? '0.0.0.0' : '127.0.0.1';

  const initialRoots = [os.homedir()];
  if (process.platform === 'darwin' && fs.existsSync('/Volumes')) {
    try {
      for (const vol of fs.readdirSync('/Volumes')) {
        if (vol !== 'Macintosh HD' && !vol.startsWith('.')) {
          initialRoots.push(path.join('/Volumes', vol));
        }
      }
    } catch { /* ignore */ }
  }

  const { server, authToken } = createDesktopServer({
    initialRoots,
    remoteEnabled,
  });

  server.listen(port, host, () => {
    console.log(`Universal File & Creator Studio running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    if (remoteEnabled && authToken) {
      console.log(`Remote Mode ENABLED. Pairing Token: ${authToken}`);
    } else {
      console.log('Remote Mode is DISABLED (local loopback only).');
    }
  });
}
