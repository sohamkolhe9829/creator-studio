/**
 * Single-file Standalone HTML Bundler.
 * Bundles index.html, assets/styles.css, and all app/core, app/adapters, app/ui
 * modules into a single zero-dependency dist/CreatorStudio-standalone.html
 * that works directly from file://, USB SSD, or Android WebView assets.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const MODULE_ORDER = [
  'app/core/security.js',
  'app/core/naturalSort.js',
  'app/core/metadataExtractor.js',
  'app/core/filterEngine.js',
  'app/core/searchEngine.js',
  'app/core/bulkRenameEngine.js',
  'app/core/smartOrganiser.js',
  'app/core/duplicateEngine.js',
  'app/core/operationManager.js',
  'app/core/backupManager.js',
  'app/core/storageAnalyser.js',
  'app/core/creatorStudio.js',
  'app/core/exporter.js',
  'app/core/settingsStore.js',
  'app/adapters/fsAdapter.js',
  'app/adapters/browserAdapter.js',
  'app/adapters/desktopAdapter.js',
  'app/adapters/androidAdapter.js',
  'app/ui/icons.js',
  'app/ui/app.js',
];

function stripModuleSyntax(code) {
  return code
    // Remove multi-line or single-line import statements
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '')
    // Convert `export default ...` or `export async function` / `export function` / `export class` / `export const` / `export let`
    .replace(/^\s*export\s+default\s+/gm, '')
    .replace(/^\s*export\s+(?=(async\s+)?function\b|class\b|const\b|let\b|var\b)/gm, '');
}

const css = fs.readFileSync(path.join(ROOT, 'assets/styles.css'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

const bundledJs = MODULE_ORDER.map((rel) => {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  return `// === ${rel} ===\n${stripModuleSyntax(src)}`;
}).join('\n\n');

const finalHtml = html
  .replace('<link rel="stylesheet" href="assets/styles.css">', () => `<style>\n${css}\n</style>`)
  .replace('<script type="module" src="app/ui/app.js"></script>', () => `<script>\n(function() {\n'use strict';\n${bundledJs}\n})();\n</script>`);

const outPath = path.join(ROOT, 'dist/CreatorStudio-standalone.html');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, finalHtml, 'utf8');
console.log(`Built standalone bundle: ${outPath} (${Math.round(finalHtml.length / 1024)} KB)`);
