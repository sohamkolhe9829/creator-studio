/**
 * Content Creator Studio Engine.
 * Handles workflow categories, creator metadata (tags, ratings, labels, notes, review status),
 * reusable project folder templates, footage ingestion with sidecar preservation,
 * and metadata-driven social media presets.
 */

import { joinRelativePath, sanitizeFilename } from './security.js';
import { findRelatedSidecars, isSidecarExtension } from './metadataExtractor.js';

export const DEFAULT_WORKFLOW_CATEGORIES = [
  'Raw Footage',
  'A-Roll',
  'B-Roll',
  'Motovlog Footage',
  'Cinematic Footage',
  'Drone Footage',
  'Audio Recordings',
  'Photographs',
  'Thumbnails',
  'Editing Assets',
  'Project Files',
  'Edited Footage',
  'Final Exports',
  'Published Content',
  'Archived Content',
];

export const COLOUR_LABELS = [
  { id: 'none', label: 'None', hex: 'transparent' },
  { id: 'red', label: 'Red (Urgent / Hero)', hex: '#ef4444' },
  { id: 'amber', label: 'Amber (B-Roll)', hex: '#f59e0b' },
  { id: 'green', label: 'Green (Approved)', hex: '#22c55e' },
  { id: 'blue', label: 'Blue (A-Roll)', hex: '#3b82f6' },
  { id: 'purple', label: 'Purple (Exported)', hex: '#a855f7' },
];

export const DEFAULT_PROJECT_TEMPLATES = [
  {
    id: 'ride_project',
    name: 'Ride / Motovlog Project',
    folders: [
      '01_Raw_Footage/Action_Camera',
      '01_Raw_Footage/Smartphone',
      '02_Audio',
      '03_Photos',
      '04_B_Roll',
      '05_Editing_Assets',
      '06_Project_Files',
      '07_Thumbnails',
      '08_Exports/YouTube',
      '08_Exports/Instagram',
      '08_Exports/Shorts',
      '09_Archive',
    ],
  },
  {
    id: 'standard_video',
    name: 'Standard YouTube Production',
    folders: [
      '01_A_Roll',
      '02_B_Roll',
      '03_Audio_SFX',
      '04_Graphics_Thumbnails',
      '05_Project_Files',
      '06_Exports',
    ],
  },
];

export const SOCIAL_MEDIA_PRESETS = [
  {
    id: 'youtube_landscape',
    name: 'YouTube Landscape (16:9)',
    match: (f) => f.category === 'video' && f.metadata?.orientation === 'landscape',
  },
  {
    id: 'youtube_shorts',
    name: 'YouTube Shorts (Vertical ≤ 60s)',
    match: (f) => f.category === 'video' && f.metadata?.orientation === 'portrait' && (f.metadata?.duration == null || f.metadata.duration <= 60),
  },
  {
    id: 'instagram_reels',
    name: 'Instagram Reels (Vertical ≤ 90s)',
    match: (f) => f.category === 'video' && f.metadata?.orientation === 'portrait' && (f.metadata?.duration == null || f.metadata.duration <= 90),
  },
  {
    id: 'instagram_stories',
    name: 'Instagram Stories (Vertical ≤ 60s)',
    match: (f) => (f.category === 'video' || f.category === 'image') && f.metadata?.orientation === 'portrait',
  },
  {
    id: 'portrait_footage',
    name: 'Portrait Footage',
    match: (f) => f.metadata?.orientation === 'portrait',
  },
  {
    id: 'square_content',
    name: 'Square Content (1:1)',
    match: (f) => f.metadata?.orientation === 'square',
  },
  {
    id: 'high_res_photos',
    name: 'High-Resolution Photos (≥ 12 MP)',
    match: (f) => f.category === 'image' && ((f.metadata?.width || 0) * (f.metadata?.height || 0)) >= 12_000_000,
  },
  {
    id: 'thumbnail_candidates',
    name: 'Thumbnail Candidates (Landscape High-Res)',
    match: (f) => f.category === 'image' && f.metadata?.orientation === 'landscape' && (f.metadata?.width || 0) >= 1280,
  },
  {
    id: 'slow_motion',
    name: 'Slow-Motion Footage (≥ 60 FPS)',
    match: (f) => f.category === 'video' && (f.metadata?.fps || 0) >= 60,
  },
  {
    id: '4k_footage',
    name: '4K Footage (≥ 3840px wide)',
    match: (f) => f.category === 'video' && ((f.metadata?.width || 0) >= 3840 || (f.metadata?.height || 0) >= 3840),
  },
  {
    id: 'high_fps',
    name: 'High Frame Rate (≥ 100 FPS)',
    match: (f) => f.category === 'video' && (f.metadata?.fps || 0) >= 100,
  },
];

export async function createProjectFromTemplate(adapter, rootId, basePath, projectName, template) {
  const safeProject = sanitizeFilename(projectName, { replaceInvalid: true });
  const projectRoot = joinRelativePath(basePath, safeProject);
  await adapter.createDirectory(rootId, projectRoot);

  const created = [projectRoot];
  for (const sub of template.folders) {
    const fullSub = joinRelativePath(projectRoot, sub);
    await adapter.createDirectory(rootId, fullSub);
    created.push(fullSub);
  }
  return { projectRoot, created };
}

/**
 * Plan a media ingestion from a camera/card to a destination project.
 * Detects already-imported files, groups sidecars (.LRF, .SRT, .THM, .DNG, .XMP),
 * and organises by camera and capture date.
 */
export function planIngestion({
  sourceFiles,
  existingDestFiles = [],
  destProjectPath = '',
  preserveStructure = false,
  organiseByCameraAndDate = true,
  includeSidecars = true,
}) {
  const existingKeys = new Set(
    existingDestFiles
      .filter((f) => !f.isDirectory)
      .map((f) => `${(f.name || '').toLowerCase()}::${f.size ?? -1}`)
  );

  const sidecarGroups = findRelatedSidecars(sourceFiles);
  const mediaFiles = sourceFiles.filter((f) =>
    !f.isDirectory && (f.category === 'video' || f.category === 'image' || f.category === 'audio')
  );

  const tasks = [];
  const alreadyImported = [];
  const queuedPaths = new Set();

  const resolveDestPath = (file) => {
    if (preserveStructure) {
      return joinRelativePath(destProjectPath, file.relativePath);
    }
    if (!organiseByCameraAndDate) {
      return joinRelativePath(destProjectPath, file.name);
    }
    const cam = [file.metadata?.cameraMake, file.metadata?.cameraModel].filter(Boolean).join('_')
      || file.metadata?.cameraSource
      || 'Camera';
    const ts = file.metadata?.capturedAt ?? file.modifiedAt ?? file.createdAt;
    const d = ts ? new Date(ts) : null;
    const dateDir = d
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      : 'Unknown_Date';
    const sub = isSidecarExtension(file.extension) ? 'Sidecars' : (file.category === 'audio' ? 'Audio' : (file.category === 'image' ? 'Photos' : 'Video'));
    return joinRelativePath(destProjectPath, cam.replace(/\s+/g, '_'), dateDir, sub, file.name);
  };

  for (const mf of mediaFiles) {
    const key = `${(mf.name || '').toLowerCase()}::${mf.size ?? -1}`;
    if (existingKeys.has(key)) {
      alreadyImported.push(mf);
      continue;
    }

    if (!queuedPaths.has(mf.relativePath)) {
      queuedPaths.add(mf.relativePath);
      tasks.push({
        file: mf,
        destPath: resolveDestPath(mf),
        isSidecar: false,
      });
    }

    if (includeSidecars) {
      const stem = (mf.name || '').replace(/\.[^.]+$/, '');
      const groupKey = `${mf.parentPath || ''}::${stem}`;
      const related = sidecarGroups.get(groupKey) || [];
      for (const rf of related) {
        if (rf.relativePath === mf.relativePath) continue;
        if (isSidecarExtension(rf.extension) && !queuedPaths.has(rf.relativePath)) {
          const rfKey = `${(rf.name || '').toLowerCase()}::${rf.size ?? -1}`;
          if (!existingKeys.has(rfKey)) {
            queuedPaths.add(rf.relativePath);
            tasks.push({
              file: rf,
              destPath: resolveDestPath(rf),
              isSidecar: true,
            });
          }
        }
      }
    }
  }

  return {
    tasks,
    alreadyImported,
    totalBytes: tasks.reduce((s, t) => s + (t.file.size || 0), 0),
  };
}

/**
 * Execute ingestion with verification and report generation (retains originals by default).
 */
export async function executeIngestion({
  plan,
  srcAdapter,
  dstAdapter,
  srcRootId,
  dstRootId,
  verifyCopied = true,
  onProgress = null,
  signal = null,
}) {
  const imported = [];
  const skipped = [];
  const failed = [];

  for (let i = 0; i < plan.tasks.length; i++) {
    if (signal?.aborted) break;
    const task = plan.tasks[i];
    try {
      const exists = await dstAdapter.exists(dstRootId, task.destPath);
      if (exists) {
        skipped.push({ srcPath: task.file.relativePath, destPath: task.destPath, reason: 'already_exists' });
      } else {
        await srcAdapter.copyFile(srcRootId, task.file.relativePath, dstRootId, task.destPath, {
          overwrite: false,
          targetAdapter: dstAdapter,
        });
        if (verifyCopied) {
          const dstStat = await dstAdapter.stat(dstRootId, task.destPath);
          if (!dstStat || (task.file.size != null && dstStat.size !== task.file.size)) {
            throw new Error('Size verification mismatch after ingest copy');
          }
        }
        imported.push({
          srcPath: task.file.relativePath,
          destPath: task.destPath,
          size: task.file.size || 0,
          isSidecar: task.isSidecar,
        });
      }
    } catch (err) {
      failed.push({ srcPath: task.file.relativePath, destPath: task.destPath, error: err.message });
    }
    if (onProgress) {
      onProgress({ current: i + 1, total: plan.tasks.length, file: task.file.name });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    originalsRetained: true,
    alreadyImportedCount: plan.alreadyImported.length,
    importedCount: imported.length,
    skippedCount: skipped.length,
    failedCount: failed.length,
    imported,
    skipped,
    failed,
  };
}
