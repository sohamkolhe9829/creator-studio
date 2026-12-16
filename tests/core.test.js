import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SecurityError,
  sanitizeFilename,
  normalizeRelativePath,
  validateArchiveEntryPath,
  SymlinkLoopGuard,
  sanitizePreviewHtml,
} from '../app/core/security.js';

import { naturalCompare, multiLevelSort, groupItems } from '../app/core/naturalSort.js';
import {
  extractMetadataFromBytes,
  findRelatedSidecars,
  classifyFile,
} from '../app/core/metadataExtractor.js';
import {
  applyFilters,
  formatFilterExpression,
  combineFilterPresets,
  toBytes,
} from '../app/core/filterEngine.js';
import { executeRecursiveSearch, matchesSearchQuery } from '../app/core/searchEngine.js';
import { MemoryFSAdapter } from '../app/adapters/memoryAdapter.js';

test('Security: path traversal, reserved names, zip slip, symlink guard, HTML sanitization', () => {
  assert.throws(() => normalizeRelativePath('../secret.txt'), SecurityError);
  assert.throws(() => normalizeRelativePath('a/../../b'), SecurityError);
  assert.throws(() => normalizeRelativePath('C:\\Windows\\System32'), SecurityError);
  assert.throws(() => normalizeRelativePath('bad\0path'), SecurityError);
  assert.equal(normalizeRelativePath('DCIM/100MEDIA/./DJI_001.MP4'), 'DCIM/100MEDIA/DJI_001.MP4');

  assert.throws(() => sanitizeFilename('CON'), SecurityError);
  assert.throws(() => sanitizeFilename('a/b.txt'), SecurityError);
  assert.equal(sanitizeFilename('CON.txt', { replaceInvalid: true }), '_CON.txt');
  assert.equal(sanitizeFilename('café_ride_🏍️.mp4'), 'café_ride_🏍️.mp4');

  assert.throws(() => validateArchiveEntryPath('/etc/passwd'), SecurityError);
  assert.throws(() => validateArchiveEntryPath('../../evil.sh'), SecurityError);
  assert.equal(validateArchiveEntryPath('folder/file.txt'), 'folder/file.txt');

  const guard = new SymlinkLoopGuard();
  assert.equal(guard.enter('inode_1'), true);
  assert.equal(guard.enter('inode_1'), false);
  guard.leave('inode_1');
  assert.equal(guard.enter('inode_1'), true);

  const dirty = '<div onclick="alert(1)"><script>steal()</script><a href="javascript:evil()">x</a><p>Safe</p></div>';
  const clean = sanitizePreviewHtml(dirty);
  assert.equal(clean.includes('<script'), false);
  assert.equal(clean.includes('onclick'), false);
  assert.equal(clean.includes('javascript:'), false);
  assert.equal(clean.includes('<p>Safe</p>'), true);
});

test('Natural Sorting, Multi-Level Sorting, Unicode & Grouping', () => {
  const names = ['DJI_10.MP4', 'DJI_2.MP4', 'DJI_1.MP4', 'DJI_20.MP4', 'über_clip.mp4', 'alpha.mp4'];
  const sorted = [...names].sort((a, b) => naturalCompare(a, b));
  assert.deepEqual(sorted.slice(0, 4), ['alpha.mp4', 'DJI_1.MP4', 'DJI_2.MP4', 'DJI_10.MP4']);

  const items = [
    { name: 'b.mp4', isDirectory: false, category: 'video', size: 100, modifiedAt: 1700000000000, metadata: { cameraSource: 'DJI Camera' } },
    { name: 'FolderA', isDirectory: true, category: 'folder', size: 0, modifiedAt: 1700000000000 },
    { name: 'a.mp4', isDirectory: false, category: 'video', size: 500, modifiedAt: 1700000000000, metadata: { cameraSource: 'DJI Camera' } },
    { name: 'c.jpg', isDirectory: false, category: 'image', size: 300, modifiedAt: 1700000000000, metadata: { cameraSource: 'Smartphone' } },
  ];

  const multi = multiLevelSort(items, [
    { field: 'category', direction: 'asc' },
    { field: 'size', direction: 'desc' },
  ], { folderPosition: 'first' });

  assert.equal(multi[0].name, 'FolderA');
  assert.equal(multi[1].name, 'c.jpg'); // 'image' < 'video'
  assert.equal(multi[2].name, 'a.mp4'); // 500 > 100
  assert.equal(multi[3].name, 'b.mp4');

  const byCam = groupItems(items.filter((i) => !i.isDirectory), 'camera');
  assert.equal(byCam.get('DJI Camera').length, 2);
  assert.equal(byCam.get('Smartphone').length, 1);
});

test('Metadata Extractor: PNG, GIF, WAV, MP4 headers & Sidecars (no fabrication)', () => {
  // Minimal PNG header (IHDR 1920x1080)
  const png = new Uint8Array(24);
  const pv = new DataView(png.buffer);
  pv.setUint32(0, 0x89504E47, false);
  pv.setUint32(16, 1920, false);
  pv.setUint32(20, 1080, false);
  const pngMeta = extractMetadataFromBytes('thumb.png', png, 24);
  assert.equal(pngMeta.width, 1920);
  assert.equal(pngMeta.height, 1080);
  assert.equal(pngMeta.orientation, 'landscape');
  assert.equal(pngMeta.aspectRatio, '16:9');
  assert.equal(pngMeta.cameraMake, undefined); // never fabricated

  // Minimal GIF header (1080x1920)
  const gif = new Uint8Array(10);
  gif[0] = 0x47; gif[1] = 0x49; gif[2] = 0x46;
  const gv = new DataView(gif.buffer);
  gv.setUint16(6, 1080, true);
  gv.setUint16(8, 1920, true);
  const gifMeta = extractMetadataFromBytes('story.gif', gif, 10);
  assert.equal(gifMeta.orientation, 'portrait');

  // Minimal WAV header (48kHz stereo, 2 seconds)
  const wav = new Uint8Array(44);
  const wv = new DataView(wav.buffer);
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  wav.set([0x66, 0x6D, 0x74, 0x20], 12); // fmt
  wv.setUint32(16, 16, true);
  wv.setUint16(22, 2, true); // channels
  wv.setUint32(24, 48000, true); // sampleRate
  wv.setUint32(28, 192000, true); // byteRate
  wav.set([0x64, 0x61, 0x74, 0x61], 36); // data
  wv.setUint32(40, 384000, true); // 2s
  const wavMeta = extractMetadataFromBytes('mic.wav', wav, 384044);
  assert.equal(wavMeta.sampleRate, 48000);
  assert.equal(wavMeta.channels, 2);
  assert.equal(wavMeta.duration, 2);

  // Sidecar detection
  const sidecars = findRelatedSidecars([
    { name: 'DJI_0001.MP4', parentPath: 'DCIM', isDirectory: false },
    { name: 'DJI_0001.LRF', parentPath: 'DCIM', isDirectory: false },
    { name: 'DJI_0001.SRT', parentPath: 'DCIM', isDirectory: false },
  ]);
  assert.equal(sidecars.get('DCIM::DJI_0001').length, 3);
  assert.equal(classifyFile('DJI_0001.MP4').category, 'video');
});

test('Master Filtration Engine: Nested AND/OR/NOT, sizes, timezone date boundaries', () => {
  const tz = 'Asia/Kolkata';
  // 2026-05-10 23:30:00+05:30
  const insideEnd = new Date('2026-05-10T23:30:00+05:30').getTime();
  // 2026-05-11 00:05:00+05:30
  const outsideEnd = new Date('2026-05-11T00:05:00+05:30').getTime();

  const files = [
    {
      name: 'DJI_001.MP4', extension: 'mp4', category: 'video',
      size: toBytes(500, 'MB'), modifiedAt: insideEnd, hidden: false,
      metadata: { width: 3840, height: 2160, fps: 60, cameraSource: 'DJI Camera' },
      creator: { tags: ['ride', '4k'], rating: 5 },
    },
    {
      name: '.hidden_tmp.mp4', extension: 'mp4', category: 'video',
      size: toBytes(600, 'MB'), modifiedAt: outsideEnd, hidden: true,
      metadata: { width: 1920, height: 1080, fps: 30 },
      creator: { tags: ['test'], rating: 1 },
    },
    {
      name: 'photo.jpg', extension: 'jpg', category: 'image',
      size: toBytes(12, 'MB'), modifiedAt: insideEnd, hidden: false,
      metadata: { width: 4000, height: 3000 },
      creator: { tags: ['ride'], rating: 4 },
    },
  ];

  const filter = {
    type: 'group',
    logic: 'AND',
    children: [
      { field: 'modifiedAt', operator: 'date_range', value: '2026-05-01', value2: '2026-05-10' },
      {
        type: 'group',
        logic: 'OR',
        children: [
          { field: 'size', operator: 'gte', value: 100, unit: 'MB' },
          { field: 'tags', operator: 'matches_all', value: ['ride'] },
        ],
      },
      {
        type: 'group',
        logic: 'NOT',
        children: [{ field: 'hidden', operator: 'equals', value: true }],
      },
    ],
  };

  const res = applyFilters(files, filter, { timeZone: tz });
  assert.equal(res.length, 2);
  assert.equal(res[0].name, 'DJI_001.MP4');
  assert.equal(res[1].name, 'photo.jpg');

  const expr = formatFilterExpression(filter);
  assert.equal(expr.includes('AND'), true);
  assert.equal(expr.includes('NOT'), true);

  const combined = combineFilterPresets([{ filter }, { filter: { type: 'group', logic: 'AND', children: [{ field: 'rating', operator: 'gte', value: 5 }] } }]);
  const res2 = applyFilters(files, combined, { timeZone: tz });
  assert.equal(res2.length, 1);
  assert.equal(res2[0].name, 'DJI_001.MP4');

  // 2026 Video Recap: .mp4, mkv, .mov + createdAt date_range + created_month grouping
  const recapClips = [
    { name: 'jan.mp4', extension: 'mp4', createdAt: new Date('2026-01-15T10:00:00Z').getTime(), modifiedAt: new Date('2026-12-01T10:00:00Z').getTime(), parentPath: 'Trips/Jan' },
    { name: 'mar.mkv', extension: 'mkv', createdAt: new Date('2026-03-20T10:00:00Z').getTime(), modifiedAt: new Date('2026-12-01T10:00:00Z').getTime(), parentPath: 'Trips/Mar' },
    { name: 'oct.mov', extension: 'mov', createdAt: new Date('2026-10-05T10:00:00Z').getTime(), modifiedAt: new Date('2026-12-01T10:00:00Z').getTime(), parentPath: 'Trips/Oct' },
    { name: 'pic.jpg', extension: 'jpg', createdAt: new Date('2026-10-05T10:00:00Z').getTime(), modifiedAt: new Date('2026-12-01T10:00:00Z').getTime(), parentPath: 'Trips/Oct' },
  ];
  const recapFilter = {
    type: 'group',
    logic: 'AND',
    children: [
      { field: 'extension', operator: 'matches_any', value: '.mp4, mkv, .mov' },
      { field: 'createdAt', operator: 'date_range', value: '2026-01-01', value2: '2026-12-31' },
    ],
  };
  const filteredRecap = applyFilters(recapClips, recapFilter, { timeZone: 'UTC' });
  assert.equal(filteredRecap.length, 3);
  const sortedRecap = multiLevelSort(filteredRecap, [{ field: 'createdAt', direction: 'asc' }]);
  const groupedRecap = groupItems(sortedRecap, 'created_month');
  assert.deepEqual([...groupedRecap.keys()], ['2026-01', '2026-03', '2026-10']);
});

test('Universal Search Engine: Recursive, depth, glob, regex, content search, cancellation', async () => {
  const adapter = new MemoryFSAdapter();
  adapter.addRoot({ rootId: 'ssd', label: 'MySSD' });
  await adapter.seedFile('ssd', 'Shoot1/DJI_001.MP4', 'video-bytes-1');
  await adapter.seedFile('ssd', 'Shoot1/DJI_001.SRT', 'GPS(18.52, 73.85) Speed 65kmh');
  await adapter.seedFile('ssd', 'Shoot1/Nested/Deep/note.txt', 'Motovlog intro script');
  await adapter.seedFile('ssd', 'Archive/old.log', 'ignore me');

  const { results: globRes } = await executeRecursiveSearch({
    adapter,
    roots: [{ rootId: 'ssd' }],
    queryConfig: { query: 'DJI_*.MP4', mode: 'glob' },
  });
  assert.equal(globRes.length, 1);
  assert.equal(globRes[0].name, 'DJI_001.MP4');

  const { results: contentRes, stats } = await executeRecursiveSearch({
    adapter,
    roots: [{ rootId: 'ssd' }],
    queryConfig: { query: 'Motovlog', searchContent: true },
  });
  assert.equal(contentRes.length, 1);
  assert.equal(contentRes[0].name, 'note.txt');
  assert.equal(stats.filesScanned, 4);

  // Depth limit test
  const { results: shallowRes } = await executeRecursiveSearch({
    adapter,
    roots: [{ rootId: 'ssd' }],
    queryConfig: { query: '', maxDepth: 1 },
  });
  assert.equal(shallowRes.some((r) => r.name === 'note.txt'), false);

  // Regex & exclude pattern
  assert.equal(matchesSearchQuery({ name: 'DJI_0042.MP4', extension: 'mp4', relativePath: 'a/DJI_0042.MP4' }, {
    query: '^DJI_\\d{4}\\.MP4$',
    mode: 'regex',
    excludePatterns: ['*.log'],
  }), true);

  // Cancellation test
  const ac = new AbortController();
  ac.abort();
  const { stats: cancelStats } = await executeRecursiveSearch({
    adapter,
    roots: [{ rootId: 'ssd' }],
    queryConfig: { query: '' },
    signal: ac.signal,
  });
  assert.equal(cancelStats.cancelled, true);
});
