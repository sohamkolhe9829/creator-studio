/**
 * Local Export & Reporting Engine.
 * Generates CSV, JSON, TXT, and standalone HTML reports locally with zero network calls.
 */

import { escapeHtml } from './security.js';
import { formatBytes } from './filterEngine.js';

function csvCell(val) {
  const str = val == null ? '' : String(val);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportRowsToCsv(rows, columns) {
  const cols = columns || (rows[0] ? Object.keys(rows[0]) : []);
  const header = cols.map(csvCell).join(',');
  const lines = rows.map((row) => cols.map((c) => csvCell(row[c])).join(','));
  return [header, ...lines].join('\n');
}

export function exportToJson(data, pretty = true) {
  return JSON.stringify(data, null, pretty ? 2 : 0);
}

export function exportRowsToTxt(title, rows, columns) {
  const cols = columns || (rows[0] ? Object.keys(rows[0]) : []);
  const lines = [
    title,
    '='.repeat(title.length),
    `Generated: ${new Date().toISOString()}`,
    `Total Items: ${rows.length}`,
    '',
  ];
  for (const row of rows) {
    lines.push(cols.map((c) => `${c}: ${row[c] ?? ''}`).join(' | '));
  }
  return lines.join('\n');
}

export function exportToStandaloneHtml(title, rows, columns, summaryPairs = []) {
  const cols = columns || (rows[0] ? Object.keys(rows[0]) : []);
  const summaryHtml = summaryPairs.length
    ? `<div class="summary">${summaryPairs.map(([k, v]) => `<div class="card"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`).join('')}</div>`
    : '';

  const thead = `<tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr>`;
  const tbody = rows.map((r) => `<tr>${cols.map((c) => `<td>${escapeHtml(r[c] ?? '')}</td>`).join('')}</tr>`).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f1115; color: #e5e7eb; margin: 24px; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  .meta { color: #9ca3af; font-size: 12px; margin-bottom: 16px; }
  .summary { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
  .card { background: #181b22; border: 1px solid #2b303b; border-radius: 8px; padding: 10px 14px; }
  .card span { display: block; font-size: 11px; color: #9ca3af; }
  .card strong { font-size: 16px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; background: #181b22; }
  th, td { border: 1px solid #2b303b; padding: 8px 10px; text-align: left; }
  th { background: #20242d; font-weight: 600; }
  tr:nth-child(even) { background: #14171d; }
</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <div class="meta">Generated locally by Universal File &amp; Creator Studio on ${escapeHtml(new Date().toISOString())}</div>
  ${summaryHtml}
  <table>
    <thead>${thead}</thead>
    <tbody>${tbody}</tbody>
  </table>
</body>
</html>`;
}

export function normalizeFilesForExport(files) {
  return files.map((f) => ({
    Name: f.name,
    Type: f.isDirectory ? 'Folder' : (f.category || 'other'),
    Extension: f.extension || '',
    SizeBytes: f.size ?? '',
    Size: f.isDirectory ? '' : formatBytes(f.size),
    RelativePath: f.relativePath || '',
    Modified: f.modifiedAt ? new Date(f.modifiedAt).toISOString() : '',
    Captured: f.metadata?.capturedAt ? new Date(f.metadata.capturedAt).toISOString() : '',
    Resolution: f.metadata?.width && f.metadata?.height ? `${f.metadata.width}x${f.metadata.height}` : '',
    DurationSec: f.metadata?.duration ?? '',
    Camera: [f.metadata?.cameraMake, f.metadata?.cameraModel].filter(Boolean).join(' ') || f.metadata?.cameraSource || '',
    Tags: (f.creator?.tags || []).join(', '),
    Rating: f.creator?.rating ?? '',
  }));
}
