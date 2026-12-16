/**
 * Operation & Transfer Manager.
 * Independent concurrent background operation queue with destination locking,
 * pause/resume/cancel/retry, conflict resolution, and cross-storage safe moves.
 */

import { joinRelativePath, splitRelativePath } from './security.js';

export function generateKeepBothName(name, existingCheckFn) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let counter = 1;
  while (counter < 10000) {
    const candidate = `${stem} (${counter})${ext}`;
    if (!existingCheckFn || !existingCheckFn(candidate)) return candidate;
    counter++;
  }
  return `${stem}_${Date.now()}${ext}`;
}

export class OperationManager {
  constructor({ concurrency = 2, onUpdate = null, onConflict = null } = {}) {
    this.concurrency = Math.max(1, concurrency);
    this.onUpdate = onUpdate;
    this.onConflict = onConflict; // async (conflictInfo) => { action: 'skip'|'replace'|'keep_both'|'rename', newName?, applyToAll?: boolean }
    this.operations = [];
    this.history = [];
    this.activeCount = 0;
    this.destinationLocks = new Set();
    this._idCounter = 1;
  }

  _notify() {
    if (this.onUpdate) {
      this.onUpdate({
        operations: this.operations.map((op) => this._publicView(op)),
        history: [...this.history],
      });
    }
  }

  _publicView(op) {
    return {
      id: op.id,
      type: op.type,
      source: op.sourceLabel,
      destination: op.destLabel,
      totalFiles: op.totalFiles,
      completedFiles: op.completedFiles,
      failedFiles: op.failedFiles,
      skippedFiles: op.skippedFiles,
      totalBytes: op.totalBytes,
      transferredBytes: op.transferredBytes,
      percentage: op.totalBytes > 0
        ? Math.min(100, Math.round((op.transferredBytes / op.totalBytes) * 100))
        : (op.totalFiles > 0 ? Math.round((op.completedFiles / op.totalFiles) * 100) : 0),
      speedBytesPerSec: op.speedBytesPerSec,
      etaSeconds: op.etaSeconds,
      currentFile: op.currentFile,
      status: op.status, // 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'
      errors: [...op.errors],
      startedAt: op.startedAt,
      finishedAt: op.finishedAt,
    };
  }

  enqueue({
    type, // 'copy' | 'move' | 'delete' | 'organise' | 'backup' | 'ingest'
    sourceLabel = '',
    destLabel = '',
    tasks = [], // [{ srcRootId, srcPath, destRootId, destPath, size, isDirectory, adapter }]
    defaultConflictPolicy = 'ask', // 'ask' | 'skip' | 'replace' | 'keep_both'
    verifyCrossStorage = true,
    adapter = null,
  }) {
    const id = `op_${this._idCounter++}_${Date.now()}`;
    const totalBytes = tasks.reduce((sum, t) => sum + (t.size || 0), 0);

    const op = {
      id,
      type,
      sourceLabel,
      destLabel,
      tasks: tasks.map((t, idx) => ({ ...t, _idx: idx, _status: 'pending' })),
      totalFiles: tasks.length,
      completedFiles: 0,
      failedFiles: 0,
      skippedFiles: 0,
      totalBytes,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      currentFile: '',
      status: 'queued',
      errors: [],
      logs: [],
      conflictPolicy: defaultConflictPolicy,
      applyToAllAction: defaultConflictPolicy !== 'ask' ? defaultConflictPolicy : null,
      verifyCrossStorage,
      adapter,
      paused: false,
      cancelled: false,
      startedAt: null,
      finishedAt: null,
    };

    this.operations.push(op);
    this._notify();
    this._drain();
    return id;
  }

  pause(opId) {
    const op = this.operations.find((o) => o.id === opId);
    if (op && (op.status === 'running' || op.status === 'queued')) {
      op.paused = true;
      op.status = 'paused';
      op.logs.push(`[${new Date().toISOString()}] Operation paused`);
      this._notify();
    }
  }

  resume(opId) {
    const op = this.operations.find((o) => o.id === opId);
    if (op && op.status === 'paused') {
      op.paused = false;
      op.status = 'queued';
      op.logs.push(`[${new Date().toISOString()}] Operation resumed`);
      this._notify();
      this._drain();
    }
  }

  cancel(opId) {
    const op = this.operations.find((o) => o.id === opId);
    if (op && !['completed', 'cancelled'].includes(op.status)) {
      op.cancelled = true;
      op.paused = false;
      op.status = 'cancelled';
      op.finishedAt = Date.now();
      op.logs.push(`[${new Date().toISOString()}] Operation cancelled`);
      this._notify();
    }
  }

  retryFailed(opId) {
    const op = this.operations.find((o) => o.id === opId);
    if (!op) return;
    let resetCount = 0;
    for (const t of op.tasks) {
      if (t._status === 'failed') {
        t._status = 'pending';
        resetCount++;
      }
    }
    if (resetCount > 0) {
      op.failedFiles = 0;
      op.errors = [];
      op.cancelled = false;
      op.paused = false;
      op.status = 'queued';
      op.finishedAt = null;
      op.logs.push(`[${new Date().toISOString()}] Retrying ${resetCount} failed items`);
      this._notify();
      this._drain();
    }
  }

  clearCompleted() {
    const finished = this.operations.filter((o) => ['completed', 'cancelled', 'failed'].includes(o.status));
    for (const op of finished) {
      this.history.unshift(this._publicView(op));
    }
    this.operations = this.operations.filter((o) => !['completed', 'cancelled', 'failed'].includes(o.status));
    this._notify();
  }

  exportLogs(opId) {
    const op = this.operations.find((o) => o.id === opId);
    if (!op) return '';
    return op.logs.join('\n');
  }

  _drain() {
    while (this.activeCount < this.concurrency) {
      const next = this.operations.find((o) => o.status === 'queued' && !o.paused && !o.cancelled);
      if (!next) break;
      this.activeCount++;
      this._runOperation(next).finally(() => {
        this.activeCount--;
        this._drain();
      });
    }
  }

  async _waitIfPaused(op) {
    while (op.paused && !op.cancelled) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async _acquireLock(destKey) {
    while (this.destinationLocks.has(destKey)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    this.destinationLocks.add(destKey);
  }

  _releaseLock(destKey) {
    this.destinationLocks.delete(destKey);
  }

  async _runOperation(op) {
    op.status = 'running';
    if (!op.startedAt) op.startedAt = Date.now();
    op.logs.push(`[${new Date().toISOString()}] Started ${op.type} (${op.totalFiles} items)`);
    this._notify();

    for (const task of op.tasks) {
      if (task._status !== 'pending') continue;
      await this._waitIfPaused(op);
      if (op.cancelled) break;

      const adapter = task.adapter || op.adapter;
      op.currentFile = task.srcPath || task.destPath || '';
      const destKey = `${task.destRootId || task.srcRootId}::${task.destPath || task.srcPath}`;

      await this._acquireLock(destKey);
      try {
        if (op.type === 'delete') {
          await adapter.deleteEntry(task.srcRootId, task.srcPath, { recursive: true });
          task._status = 'done';
          op.completedFiles++;
          op.transferredBytes += task.size || 0;
          op.logs.push(`[OK] Deleted ${task.srcPath}`);
        } else {
          let finalDestPath = task.destPath;
          const exists = await adapter.exists(task.destRootId, finalDestPath);

          if (exists && !task.isDirectory) {
            let action = op.applyToAllAction;
            let customName = null;

            if (!action && this.onConflict) {
              const srcStat = await adapter.stat(task.srcRootId, task.srcPath).catch(() => null);
              const dstStat = await adapter.stat(task.destRootId, finalDestPath).catch(() => null);
              const decision = await this.onConflict({
                opId: op.id,
                source: srcStat || { path: task.srcPath, size: task.size },
                destination: dstStat || { path: finalDestPath },
              });
              action = decision?.action || 'skip';
              customName = decision?.newName || null;
              if (decision?.applyToAll) {
                op.applyToAllAction = action;
              }
            }

            if (!action || action === 'skip') {
              task._status = 'skipped';
              op.skippedFiles++;
              op.logs.push(`[SKIP] Conflict at ${finalDestPath}`);
              this._notify();
              continue;
            }
            if (action === 'keep_both' || action === 'rename') {
              const { parent, name } = splitRelativePath(finalDestPath);
              let newName = customName;
              if (!newName) {
                const siblings = await adapter.listDirectory(task.destRootId, parent).catch(() => []);
                const existingSet = new Set(siblings.map((s) => s.name.toLowerCase()));
                newName = generateKeepBothName(name, (cand) => existingSet.has(cand.toLowerCase()));
              }
              finalDestPath = joinRelativePath(parent, newName);
            }
          }

          const isCrossStorage = task.srcRootId !== task.destRootId;
          const onTaskProgress = (deltaBytes) => {
            op.transferredBytes += deltaBytes;
            const elapsedSec = Math.max(0.1, (Date.now() - op.startedAt) / 1000);
            op.speedBytesPerSec = Math.round(op.transferredBytes / elapsedSec);
            const remaining = Math.max(0, op.totalBytes - op.transferredBytes);
            op.etaSeconds = op.speedBytesPerSec > 0 ? Math.round(remaining / op.speedBytesPerSec) : null;
            this._notify();
          };

          if (task.isDirectory) {
            await adapter.createDirectory(task.destRootId, finalDestPath);
          } else if (op.type === 'move' && !isCrossStorage && adapter.moveFile) {
            await adapter.moveFile(task.srcRootId, task.srcPath, task.destRootId, finalDestPath, {
              overwrite: true,
              onProgress: onTaskProgress,
            });
          } else {
            // Copy (or cross-storage move: copy -> verify -> delete source)
            await adapter.copyFile(task.srcRootId, task.srcPath, task.destRootId, finalDestPath, {
              overwrite: true,
              onProgress: onTaskProgress,
            });

            if (op.type === 'move') {
              if (isCrossStorage && op.verifyCrossStorage) {
                const dstStat = await adapter.stat(task.destRootId, finalDestPath);
                if (!dstStat || (task.size != null && dstStat.size !== task.size)) {
                  throw new Error(`Cross-storage verification failed for ${finalDestPath}`);
                }
              }
              await adapter.deleteEntry(task.srcRootId, task.srcPath, { recursive: false });
            }
          }

          if (task.size && op.transferredBytes < op.totalBytes) {
            // Ensure completed task bytes are accounted if adapter didn't emit chunk progress
            // (tracked via delta if needed)
          }
          task._status = 'done';
          op.completedFiles++;
          op.logs.push(`[OK] ${op.type} ${task.srcPath} -> ${finalDestPath}`);
        }
      } catch (err) {
        task._status = 'failed';
        op.failedFiles++;
        op.errors.push({ file: task.srcPath, message: err.message });
        op.logs.push(`[ERR] ${task.srcPath}: ${err.message}`);
      } finally {
        this._releaseLock(destKey);
      }

      const elapsedSec = Math.max(0.1, (Date.now() - op.startedAt) / 1000);
      op.speedBytesPerSec = Math.round(op.transferredBytes / elapsedSec);
      const remaining = Math.max(0, op.totalBytes - op.transferredBytes);
      op.etaSeconds = op.speedBytesPerSec > 0 ? Math.round(remaining / op.speedBytesPerSec) : null;
      this._notify();
    }

    if (!op.cancelled) {
      op.status = op.failedFiles > 0 && op.completedFiles === 0 ? 'failed' : 'completed';
      op.finishedAt = Date.now();
      op.logs.push(`[${new Date().toISOString()}] Finished (${op.completedFiles} ok, ${op.failedFiles} failed, ${op.skippedFiles} skipped)`);
    }
    this._notify();
  }
}
