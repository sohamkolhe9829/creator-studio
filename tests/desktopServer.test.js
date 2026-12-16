import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createDesktopServer } from '../platform/desktop/server.mjs';
import { DesktopHTTPAdapter } from '../app/adapters/desktopAdapter.js';

test('Desktop Server & DesktopHTTPAdapter: CRUD, Range streaming, hash, traversal block & remote auth', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-desk-'));
  const { server, roots } = createDesktopServer({ initialRoots: [tmpDir], remoteEnabled: false });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adapter = new DesktopHTTPAdapter({ baseUrl });

  try {
    const rList = await adapter.getRoots();
    assert.equal(rList.length, 1);
    const rootId = rList[0].rootId;

    await adapter.createDirectory(rootId, 'Shoot_A');
    await adapter.writeFile(rootId, 'Shoot_A/hello.txt', '0123456789ABCDEF');

    const slice = await adapter.readTextSlice(rootId, 'Shoot_A/hello.txt', 4, 6);
    assert.equal(slice, '456789');

    const hash = await adapter.computeHash(rootId, 'Shoot_A/hello.txt');
    assert.equal(hash.length, 64);

    await adapter.copyFile(rootId, 'Shoot_A/hello.txt', rootId, 'Shoot_A/hello_copy.txt');
    assert.equal(await adapter.exists(rootId, 'Shoot_A/hello_copy.txt'), true);

    await adapter.rename(rootId, 'Shoot_A/hello_copy.txt', 'renamed.txt');
    assert.equal(await adapter.exists(rootId, 'Shoot_A/renamed.txt'), true);

    await adapter.deleteEntry(rootId, 'Shoot_A/renamed.txt');
    assert.equal(await adapter.exists(rootId, 'Shoot_A/renamed.txt'), false);

    // Path traversal blocked on HTTP endpoint
    const badRes = await fetch(`${baseUrl}/api/list?rootId=${encodeURIComponent(rootId)}&path=../../etc`);
    assert.equal(badRes.status, 403);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Desktop Server Remote Mode: enforces pairing token authentication', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-rem-'));
  const { server, authToken } = createDesktopServer({ initialRoots: [tmpDir], remoteEnabled: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/roots`);
    assert.equal(unauth.status, 401);

    const auth = await fetch(`${baseUrl}/api/roots`, { headers: { 'X-Creator-Token': authToken } });
    assert.equal(auth.status, 200);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
