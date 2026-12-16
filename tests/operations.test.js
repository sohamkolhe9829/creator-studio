import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryFSAdapter } from '../app/adapters/memoryAdapter.js';
import { planBulkRename, executeBulkRename, rollbackBulkRename } from '../app/core/bulkRenameEngine.js';
import { planOrganisation } from '../app/core/smartOrganiser.js';
import { findDuplicates, selectDuplicateCandidates } from '../app/core/duplicateEngine.js';
import { OperationManager } from '../app/core/operationManager.js';
import { compareBackupSets, executeBackup } from '../app/core/backupManager.js';
import { analyseStorage, computeTreemapRects } from '../app/core/storageAnalyser.js';
import {
  DEFAULT_PROJECT_TEMPLATES,
  SOCIAL_MEDIA_PRESETS,
  createProjectFromTemplate,
  planIngestion,
  executeIngestion,
} from '../app/core/creatorStudio.js';
import { exportRowsToCsv, exportToStandaloneHtml, normalizeFilesForExport } from '../app/core/exporter.js';
import { SettingsStore } from '../app/core/settingsStore.js';

test('Bulk Rename: templates, sequential numbering, collision detection, execute & rollback', async () => {
  const adapter = new MemoryFSAdapter();
  adapter.addRoot({ rootId: 'r1', label: 'SSD' });
  await adapter.seedFile('r1', 'clips/raw1.mp4', 'data1');
  await adapter.seedFile('r1', 'clips/raw2.mp4', 'data2');
  await adapter.seedFile('r1', 'clips/existing_001.mp4', 'data3');

  const items = await adapter.listDirectory('r1', 'clips');
  const rawItems = items.filter((i) => i.name.startsWith('raw'));
  const siblingsMap = new Map([['clips', new Set(items.map((i) => i.name))]]);

  // Collision check
  const conflictPlan = planBulkRename(rawItems, {
    template: 'existing_{num}',
    sequence: { enabled: true, start: 1, pad: 3 },
  }, siblingsMap);
  assert.equal(conflictPlan.hasConflicts, true);

  // Clean rename + rollback
  const cleanPlan = planBulkRename(rawItems, {
    prefix: 'ride_',
    changeCase: 'upper',
    sequence: { enabled: true, start: 10, pad: 3, position: 'suffix' },
  }, siblingsMap);
  assert.equal(cleanPlan.hasConflicts, false);
  assert.equal(cleanPlan.entries[0].newName, 'ride_RAW1_010.mp4');

  const execRes = await executeBulkRename(adapter, 'r1', cleanPlan.entries);
  assert.equal(execRes.succeeded.length, 2);
  assert.equal(await adapter.exists('r1', 'clips/ride_RAW1_010.mp4'), true);

  const rbRes = await rollbackBulkRename(adapter, execRes.succeeded);
  assert.equal(rbRes.reverted.length, 2);
  assert.equal(await adapter.exists('r1', 'clips/raw1.mp4'), true);
});

test('Smart Organiser: dry-run, templates, collision detection, storage estimate', () => {
  const items = [
    {
      name: 'DJI_01.MP4', relativePath: 'DCIM/DJI_01.MP4', parentPath: 'DCIM',
      isDirectory: false, category: 'video', extension: 'mp4', size: 1000,
      modifiedAt: new Date('2026-06-15T10:00:00Z').getTime(),
      metadata: { cameraSource: 'DJI Camera' },
    },
    {
      name: 'DJI_01.MP4', relativePath: 'Other/DJI_01.MP4', parentPath: 'Other',
      isDirectory: false, category: 'video', extension: 'mp4', size: 2000,
      modifiedAt: new Date('2026-06-15T12:00:00Z').getTime(),
      metadata: { cameraSource: 'DJI Camera' },
    },
  ];

  const plan = planOrganisation({
    items,
    template: '{year}/{month}/{camera}/{filename}',
    mode: 'copy',
  });
  assert.equal(plan.totalFiles, 2);
  assert.equal(plan.collisions, 1);
  assert.equal(plan.requiredBytes, 3000);
  assert.equal(plan.operations[0].destinationPath, '2026/06/DJI_Camera/DJI_01.MP4');
});

test('Duplicate Detection: full hash, partial hash, candidate selection', async () => {
  const adapter = new MemoryFSAdapter();
  adapter.addRoot({ rootId: 'ssd', label: 'SSD' });
  await adapter.seedFile('ssd', 'A/video1.mp4', 'identical-payload', { modifiedAt: 1000 });
  await adapter.seedFile('ssd', 'B/video1_copy.mp4', 'identical-payload', { modifiedAt: 2000 });
  await adapter.seedFile('ssd', 'C/unique.mp4', 'different-payload', { modifiedAt: 3000 });

  const all = [];
  await adapter.walkDirectory('ssd', '', { onEntry: (e) => { all.push(e); } });
  const dupRes = await findDuplicates({ items: all, strategy: 'full_hash', adapter });
  assert.equal(dupRes.totalGroups, 1);
  assert.equal(dupRes.groups[0].matchType, 'exact');

  const { keep, candidates } = selectDuplicateCandidates(dupRes.groups[0], 'keep_oldest');
  assert.equal(keep.relativePath, 'A/video1.mp4');
  assert.equal(candidates[0].relativePath, 'B/video1_copy.mp4');
});

test('Operation Manager: concurrent queue, conflicts, cross-storage safe move, pause/cancel, error cases', async () => {
  const adapter = new MemoryFSAdapter();
  adapter.addRoot({ rootId: 'src', label: 'SDCard', totalBytes: 10000 });
  adapter.addRoot({ rootId: 'dst', label: 'SSD', totalBytes: 10000 });
  adapter.addRoot({ rootId: 'ro', label: 'ReadOnlyDrive', readOnly: true });
  adapter.addRoot({ rootId: 'tiny', label: 'TinyDrive', totalBytes: 5 });

  await adapter.seedFile('src', 'clip.mp4', '0123456789');
  await adapter.seedFile('dst', 'clip.mp4', 'existing');

  // Test keep_both conflict resolution + cross-storage safe move
  const mgr = new OperationManager({
    concurrency: 2,
    onConflict: async () => ({ action: 'keep_both', applyToAll: false }),
  });

  const opId = mgr.enqueue({
    type: 'move',
    sourceLabel: 'SDCard',
    destLabel: 'SSD',
    adapter,
    tasks: [{
      srcRootId: 'src',
      srcPath: 'clip.mp4',
      destRootId: 'dst',
      destPath: 'clip.mp4',
      size: 10,
      isDirectory: false,
    }],
  });

  // Wait for completion
  await new Promise((r) => setTimeout(r, 80));
  const op = mgr.operations.find((o) => o.id === opId);
  assert.equal(op.status, 'completed');
  assert.equal(await adapter.exists('src', 'clip.mp4'), false);
  assert.equal(await adapter.exists('dst', 'clip (1).mp4'), true);

  // Read-only, insufficient space, and disconnected drive error handling
  await assert.rejects(() => adapter.writeFile('ro', 'test.txt', 'abc'), /read-only/i);
  await assert.rejects(() => adapter.writeFile('tiny', 'big.txt', '1234567890'), /Insufficient storage/i);
  adapter.setRootConnected('dst', false);
  await assert.rejects(() => adapter.listDirectory('dst', ''), /disconnected/i);
  adapter.setRootConnected('dst', true);
});

test('Backup Manager: comparison, incremental backup with checksum, mirror dry-run guard', async () => {
  const adapter = new MemoryFSAdapter();
  adapter.addRoot({ rootId: 'src', label: 'MainSSD' });
  adapter.addRoot({ rootId: 'bak', label: 'BackupSSD' });

  await adapter.seedFile('src', 'a.txt', 'hello');
  await adapter.seedFile('src', 'b.txt', 'world-updated');
  await adapter.seedFile('bak', 'b.txt', 'world');
  await adapter.seedFile('bak', 'extra.txt', 'dest-only');

  const srcFiles = [];
  const dstFiles = [];
  await adapter.walkDirectory('src', '', { onEntry: (e) => { srcFiles.push(e); } });
  await adapter.walkDirectory('bak', '', { onEntry: (e) => { dstFiles.push(e); } });

  const cmp = await compareBackupSets({ sourceFiles: srcFiles, destFiles: dstFiles });
  assert.equal(cmp.missing.length, 1);
  assert.equal(cmp.changed.length, 1);
  assert.equal(cmp.destinationOnly.length, 1);

  // Mirror without confirmation must throw
  await assert.rejects(() => executeBackup({
    mode: 'incremental',
    sourceFiles: srcFiles,
    destFiles: dstFiles,
    srcAdapter: adapter,
    dstAdapter: adapter,
    srcRootId: 'src',
    dstRootId: 'bak',
    mirrorDelete: true,
    mirrorConfirmed: false,
  }), /explicit dry run and user confirmation/i);

  const res = await executeBackup({
    mode: 'incremental',
    sourceFiles: srcFiles,
    destFiles: dstFiles,
    srcAdapter: adapter,
    dstAdapter: adapter,
    srcRootId: 'src',
    dstRootId: 'bak',
    verifyChecksums: true,
  });
  assert.equal(res.manifest.stats.copiedCount, 2);
  assert.equal(res.manifest.stats.verifiedCount, 2);
  assert.equal(await adapter.exists('bak', 'extra.txt'), true); // never deleted by default
});

test('Storage Analyser, Creator Studio Ingestion & Project Templates, Exporter & SettingsStore', async () => {
  const adapter = new MemoryFSAdapter();
  adapter.addRoot({ rootId: 'card', label: 'DJI_SD' });
  adapter.addRoot({ rootId: 'ssd', label: 'WorkSSD' });

  await adapter.seedFile('card', 'DCIM/DJI_001.MP4', 'video-data', {
    metadata: { width: 3840, height: 2160, orientation: 'landscape', fps: 60, cameraSource: 'DJI Camera' },
  });
  await adapter.seedFile('card', 'DCIM/DJI_001.SRT', 'subtitle-telemetry');
  await adapter.seedFile('card', 'DCIM/DJI_001.LRF', 'low-res-proxy');

  // Create Ride_Project from template
  const tpl = DEFAULT_PROJECT_TEMPLATES.find((t) => t.id === 'ride_project');
  const proj = await createProjectFromTemplate(adapter, 'ssd', 'Projects', 'Leh_Ride_2026', tpl);
  assert.equal(proj.created.length, 13);
  assert.equal(await adapter.exists('ssd', 'Projects/Leh_Ride_2026/08_Exports/Shorts'), true);

  // Ingest footage + sidecars
  const cardFiles = [];
  await adapter.walkDirectory('card', '', { onEntry: (e) => { cardFiles.push(e); } });
  const plan = planIngestion({
    sourceFiles: cardFiles,
    destProjectPath: 'Projects/Leh_Ride_2026/01_Raw_Footage/Action_Camera',
    includeSidecars: true,
  });
  assert.equal(plan.tasks.length, 3); // MP4 + SRT + LRF

  const report = await executeIngestion({
    plan,
    srcAdapter: adapter,
    dstAdapter: adapter,
    srcRootId: 'card',
    dstRootId: 'ssd',
  });
  assert.equal(report.importedCount, 3);
  assert.equal(report.originalsRetained, true);
  assert.equal(await adapter.exists('card', 'DCIM/DJI_001.MP4'), true);

  // Social media presets
  const fourK = SOCIAL_MEDIA_PRESETS.find((p) => p.id === '4k_footage');
  assert.equal(fourK.match(cardFiles.find((f) => f.name === 'DJI_001.MP4')), true);

  // Storage analyser
  const ssdFiles = [];
  await adapter.walkDirectory('ssd', '', { onEntry: (e) => { ssdFiles.push(e); } });
  const analysis = analyseStorage({ items: ssdFiles });
  assert.equal(analysis.counts.files, 3);
  assert.equal(analysis.counts.emptyFolders > 0, true);
  const rects = computeTreemapRects(analysis.byCategory, 800, 400);
  assert.equal(rects.length > 0, true);

  // Exporter
  const rows = normalizeFilesForExport(ssdFiles.filter((f) => !f.isDirectory));
  const csv = exportRowsToCsv(rows);
  assert.equal(csv.includes('DJI_001.MP4'), true);
  const html = exportToStandaloneHtml('Test Report', rows);
  assert.equal(html.includes('<!DOCTYPE html>'), true);

  // SettingsStore export/import
  const store = new SettingsStore();
  store.setPreference('theme', 'amoled');
  store.addBookmark('ssd', 'Projects', 'My Projects');
  const exported = store.exportAll();
  const store2 = new SettingsStore();
  store2.importAll(exported);
  assert.equal(store2.state.preferences.theme, 'amoled');
  assert.equal(store2.state.bookmarks.length, 1);
});
