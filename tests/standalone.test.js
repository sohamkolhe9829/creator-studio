import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('Standalone HTML bundle: zero external dependencies & valid JS syntax', () => {
  const htmlPath = path.join(ROOT, 'dist/CreatorStudio-standalone.html');
  assert.equal(fs.existsSync(htmlPath), true, 'CreatorStudio-standalone.html must exist');
  const html = fs.readFileSync(htmlPath, 'utf8');

  // Must not load external scripts, fonts, or stylesheets
  assert.equal(/<script[^>]+src=/i.test(html), false, 'Must not contain external script src');
  assert.equal(/<link[^>]+href=["']https?:/i.test(html), false, 'Must not contain external stylesheet/font links');

  // Extract inline <script> and verify syntax
  const m = /<script>\n([\s\S]*)\n<\/script>/.exec(html);
  assert.ok(m && m[1], 'Inline bundled script must be present');
  assert.doesNotThrow(() => new vm.Script(m[1]), 'Bundled JS must parse with zero syntax errors');
});

test('Android Debug APK: exists and contains classes.dex, AndroidManifest.xml, and assets/index.html', () => {
  const apkPath = path.join(ROOT, 'dist/CreatorStudio-debug.apk');
  assert.equal(fs.existsSync(apkPath), true, 'CreatorStudio-debug.apk must exist');
  const listing = execFileSync('unzip', ['-l', apkPath], { encoding: 'utf8' });
  assert.equal(listing.includes('classes.dex'), true);
  assert.equal(listing.includes('AndroidManifest.xml'), true);
  assert.equal(listing.includes('assets/index.html'), true);
});
