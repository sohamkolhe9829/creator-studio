/**
 * Smart Rule-Based File Organisation Engine.
 * Supports custom path templates, copy/move, preserve/flatten structure,
 * collision detection, dry-run preview, storage estimation, and reports.
 */

import { normalizeRelativePath, sanitizeFilename } from './security.js';
import { evaluateFilterGroup } from './filterEngine.js';

export function resolveOrganiseTemplate(item, template = '{year}/{month}/{file_type}/{filename}', options = {}) {
  const ts = item.metadata?.capturedAt ?? item.modifiedAt ?? item.createdAt;
  const d = ts ? new Date(ts) : null;
  const year = d ? String(d.getFullYear()) : 'Unknown_Year';
  const month = d ? String(d.getMonth() + 1).padStart(2, '0') : '00';
  const day = d ? String(d.getDate()).padStart(2, '0') : '00';
  const captureDate = d ? `${year}-${month}-${day}` : 'Unknown_Date';

  const camera = [item.metadata?.cameraMake, item.metadata?.cameraModel].filter(Boolean).join('_')
    || item.metadata?.cameraSource
    || 'Unknown_Camera';

  const resolution = (item.metadata?.width && item.metadata?.height)
    ? `${item.metadata.width}x${item.metadata.height}`
    : 'Unknown_Resolution';

  const orientation = item.metadata?.orientation || 'Unknown_Orientation';
  const fileType = item.category || 'other';
  const extension = (item.extension || 'no_ext').toUpperCase();
  const project = options.projectName || item.creator?.project || 'General';
  const safeName = sanitizeFilename(item.name, { replaceInvalid: true });

  let rendered = template
    .replace(/\{year\}/g, year)
    .replace(/\{month\}/g, month)
    .replace(/\{day\}/g, day)
    .replace(/\{capture_date\}/g, captureDate)
    .replace(/\{file_type\}/g, fileType)
    .replace(/\{extension\}/g, extension)
    .replace(/\{camera\}/g, camera.replace(/[^a-zA-Z0-9_-]+/g, '_'))
    .replace(/\{resolution\}/g, resolution)
    .replace(/\{orientation\}/g, orientation)
    .replace(/\{project\}/g, project.replace(/[^a-zA-Z0-9_-]+/g, '_'))
    .replace(/\{filename\}/g, safeName);

  if (options.preserveStructure && item.parentPath) {
    const idx = rendered.lastIndexOf('/');
    if (idx !== -1) {
      rendered = `${rendered.slice(0, idx)}/${item.parentPath}/${rendered.slice(idx + 1)}`;
    } else {
      rendered = `${item.parentPath}/${rendered}`;
    }
  }

  return normalizeRelativePath(rendered);
}

/**
 * Build a dry-run organisation plan with collision detection and storage estimation.
 */
export function planOrganisation({
  items,
  destinationRootPath = '',
  template = '{year}/{month}/{file_type}/{filename}',
  mode = 'copy', // 'copy' | 'move'
  preserveStructure = false,
  projectName = 'General',
  filterGroup = null,
  existingDestinations = new Set(),
}) {
  const files = items.filter((i) => !i.isDirectory && (!filterGroup || evaluateFilterGroup(i, filterGroup)));
  const operations = [];
  const seenTargets = new Set();
  let requiredBytes = 0;
  let collisions = 0;

  for (const item of files) {
    const relTarget = resolveOrganiseTemplate(item, template, { preserveStructure, projectName });
    const fullTarget = normalizeRelativePath(
      destinationRootPath ? `${destinationRootPath}/${relTarget}` : relTarget
    );

    const hasCollision = seenTargets.has(fullTarget) || existingDestinations.has(fullTarget);
    if (hasCollision) collisions++;
    seenTargets.add(fullTarget);

    if (mode === 'copy') {
      requiredBytes += item.size || 0;
    }

    operations.push({
      item,
      sourcePath: item.relativePath,
      destinationPath: fullTarget,
      size: item.size || 0,
      collision: hasCollision,
    });
  }

  return {
    mode,
    template,
    operations,
    totalFiles: operations.length,
    collisions,
    requiredBytes,
  };
}
