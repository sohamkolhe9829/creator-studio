/**
 * Universal File & Creator Studio — Main Application Controller.
 * Unifies Browser, Desktop, and Android SAF adapters under one shared UI & core engine.
 */

import { escapeHtml, sanitizePreviewHtml, joinRelativePath, splitRelativePath } from '../core/security.js';
import { multiLevelSort, groupItems } from '../core/naturalSort.js';
import { applyFilters, formatFilterExpression, formatBytes, FILTER_FIELDS } from '../core/filterEngine.js';
import { executeRecursiveSearch } from '../core/searchEngine.js';
import { planBulkRename, executeBulkRename, rollbackBulkRename } from '../core/bulkRenameEngine.js';
import { planOrganisation } from '../core/smartOrganiser.js';
import { findDuplicates, selectDuplicateCandidates } from '../core/duplicateEngine.js';
import { OperationManager } from '../core/operationManager.js';
import { executeBackup } from '../core/backupManager.js';
import { analyseStorage, computeTreemapRects } from '../core/storageAnalyser.js';
import {
  DEFAULT_WORKFLOW_CATEGORIES,
  COLOUR_LABELS,
  DEFAULT_PROJECT_TEMPLATES,
  SOCIAL_MEDIA_PRESETS,
  createProjectFromTemplate,
  planIngestion,
  executeIngestion,
} from '../core/creatorStudio.js';
import { exportRowsToCsv, exportToJson, exportRowsToTxt, exportToStandaloneHtml, normalizeFilesForExport } from '../core/exporter.js';
import { SettingsStore } from '../core/settingsStore.js';
import { BrowserFSAdapter } from '../adapters/browserAdapter.js';
import { DesktopHTTPAdapter } from '../adapters/desktopAdapter.js';
import { AndroidSAFAdapter } from '../adapters/androidAdapter.js';
import { icon, categoryIcon } from './icons.js';

const store = new SettingsStore();
store.load();

let adapter = null;
let roots = [];
let tabs = [];
let closedTabs = [];
let activeTabId = null;
let splitPaneTabId = null;
let clipboard = null; // { action: 'copy'|'cut', rootId, items }
let lastBulkRenameRollback = null;
let activeSearchAbort = null;
let searchProgress = null;
let duplicateResult = null;
let storageAnalysis = null;
let previewState = { zoom: 1, rotate: 0, objectUrl: null };
let showFilterPanel = false;
let showOpDrawer = false;
let currentMode = 'explorer'; // 'explorer'|'creator'|'organiser'|'rename'|'duplicates'|'analyser'|'backup'

const opManager = new OperationManager({
  concurrency: store.state.preferences.concurrency || 2,
  onUpdate: () => renderOpDrawer(),
  onConflict: async ({ source, destination }) => {
    const choice = window.prompt(
      `File conflict at "${destination.path}".\nType: skip, replace, or keep_both`,
      'keep_both'
    );
    const act = ['skip', 'replace', 'keep_both'].includes(choice) ? choice : 'skip';
    return { action: act, applyToAll: false };
  },
});

function createTab(overrides = {}) {
  const id = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    title: 'New Tab',
    pinned: false,
    rootId: roots[0]?.rootId || null,
    currentPath: '',
    history: [''],
    historyIndex: 0,
    entries: [],
    searchResults: null,
    searchQuery: '',
    searchMode: 'partial',
    filterGroup: { type: 'group', logic: 'AND', children: [] },
    sortConfigs: [{ field: 'natural', direction: 'asc' }],
    groupBy: 'none',
    viewMode: 'table', // 'table'|'compact'|'large'|'grid'|'gallery'|'media'|'timeline'
    flatMode: false,
    selectedPaths: new Set(),
    lastSelectedPath: null,
    activePreviewPath: null,
    ...overrides,
  };
}

function getActiveTab() {
  return tabs.find((t) => t.id === activeTabId) || tabs[0];
}

function applyThemeAndDensity() {
  const theme = store.state.preferences.theme || 'dark';
  const resolved = theme === 'system'
    ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    : theme;
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.setAttribute('data-density', store.state.preferences.density || 'comfortable');
}

async function detectAndInitAdapter() {
  if (typeof window !== 'undefined' && window.CreatorStudioNative) {
    adapter = new AndroidSAFAdapter();
  } else if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        adapter = new DesktopHTTPAdapter({ baseUrl: window.location.origin });
      }
    } catch { /* fallback to browser */ }
  }
  if (!adapter) {
    adapter = new BrowserFSAdapter();
  }
  try {
    roots = await adapter.getRoots();
  } catch {
    roots = [];
  }
}

async function loadTabDirectory(tab, path = tab.currentPath, pushHistory = false) {
  if (!tab || !tab.rootId) {
    tab.entries = [];
    renderAll();
    return;
  }
  tab.isLoading = true;
  renderWorkspace();
  try {
    const items = await adapter.listDirectory(tab.rootId, path);
    // Attach persisted creator metadata
    for (const item of items) {
      const cm = store.getCreatorMeta(tab.rootId, item.relativePath);
      if (cm) item.creator = cm;
    }
    tab.currentPath = path;
    tab.entries = items;
    tab.searchResults = null;
    if (pushHistory) {
      tab.history = tab.history.slice(0, tab.historyIndex + 1);
      tab.history.push(path);
      tab.historyIndex = tab.history.length - 1;
    }
    const rootLabel = roots.find((r) => r.rootId === tab.rootId)?.label || 'Storage';
    tab.title = path ? path.split('/').pop() : rootLabel;
    store.recordRecent(tab.rootId, path, tab.title);
  } catch (err) {
    showToast(`Failed to read directory: ${err.message}`, 'danger');
  } finally {
    tab.isLoading = false;
  }
  renderAll();
}

function getVisibleItems(tab) {
  let items = tab.searchResults !== null ? tab.searchResults : tab.entries;
  if (tab.flatMode) {
    items = items.filter((i) => !i.isDirectory);
  }
  if (!store.state.preferences.showHidden) {
    items = items.filter((i) => !i.hidden);
  }
  if (tab.searchQuery && tab.searchResults === null) {
    const q = tab.searchQuery.toLowerCase();
    items = items.filter((i) => (i.name || '').toLowerCase().includes(q));
  }
  items = applyFilters(items, tab.filterGroup, {
    timeZone: store.state.preferences.timezone || undefined,
  });
  return multiLevelSort(items, tab.sortConfigs, {
    folderPosition: store.state.preferences.folderPosition || 'first',
  });
}

function showToast(msg, tone = 'info') {
  const el = document.getElementById('toastContainer');
  if (!el) return;
  const item = document.createElement('div');
  item.className = 'card';
  item.style.cssText = `padding:8px 14px; border-left:3px solid var(--${tone === 'danger' ? 'danger' : tone === 'success' ? 'success' : 'accent'}); box-shadow:0 6px 20px rgba(0,0,0,0.4);`;
  item.textContent = msg;
  el.appendChild(item);
  setTimeout(() => item.remove(), 4000);
}

function triggerDownload(filename, content, mime = 'text/plain') {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- Rendering ---
function renderTopBar() {
  const tab = getActiveTab();
  const rootObj = roots.find((r) => r.rootId === tab?.rootId);
  const crumbsEl = document.getElementById('breadcrumbs');
  if (crumbsEl) {
    const parts = (tab?.currentPath || '').split('/').filter(Boolean);
    let html = `<span class="crumb" data-crumb="">${escapeHtml(rootObj?.label || 'No Storage')}</span>`;
    let acc = '';
    for (const p of parts) {
      acc = acc ? `${acc}/${p}` : p;
      html += `<span class="crumb-sep">/</span><span class="crumb" data-crumb="${escapeHtml(acc)}">${escapeHtml(p)}</span>`;
    }
    crumbsEl.innerHTML = html;
    crumbsEl.querySelectorAll('.crumb').forEach((el) => {
      el.onclick = () => loadTabDirectory(tab, el.dataset.crumb, true);
    });
  }

  const searchInput = document.getElementById('globalSearchInput');
  if (searchInput && document.activeElement !== searchInput) {
    searchInput.value = tab?.searchQuery || '';
  }

  const backBtn = document.getElementById('btnBack');
  const fwdBtn = document.getElementById('btnForward');
  const upBtn = document.getElementById('btnUp');
  if (backBtn) backBtn.disabled = !tab || tab.historyIndex <= 0;
  if (fwdBtn) fwdBtn.disabled = !tab || tab.historyIndex >= tab.history.length - 1;
  if (upBtn) upBtn.disabled = !tab || !tab.currentPath;
}

function renderTabBar() {
  const bar = document.getElementById('tabBar');
  if (!bar) return;
  let html = '';
  for (const t of tabs) {
    const active = t.id === activeTabId ? 'active' : '';
    const pin = t.pinned ? '📌 ' : '';
    html += `<div class="tab ${active}" data-tab-id="${t.id}">
      <span class="tab-title">${pin}${escapeHtml(t.title)}</span>
      ${!t.pinned ? `<span class="tab-close" data-close-tab="${t.id}" title="Close tab">×</span>` : ''}
    </div>`;
  }
  html += `<button class="icon-btn" id="btnNewTab" title="New Tab (Ctrl+T)">${icon('plus', 14)}</button>`;
  if (closedTabs.length > 0) {
    html += `<button id="btnRestoreTab" title="Restore Closed Tab">↺ Reopen</button>`;
  }
  html += `<button id="btnSplitPane" title="Toggle Split Pane">${splitPaneTabId ? '◫ Single' : '◫ Split'}</button>`;
  bar.innerHTML = html;

  bar.querySelectorAll('.tab').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.dataset.closeTab) return;
      activeTabId = el.dataset.tabId;
      renderAll();
    };
    el.ondblclick = () => {
      const t = tabs.find((x) => x.id === el.dataset.tabId);
      if (!t) return;
      const name = window.prompt('Rename tab:', t.title);
      if (name) { t.title = name; renderTabBar(); }
    };
  });
  bar.querySelectorAll('[data-close-tab]').forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      closeTab(el.dataset.closeTab);
    };
  });
  document.getElementById('btnNewTab').onclick = () => {
    const nt = createTab({ rootId: getActiveTab()?.rootId || roots[0]?.rootId || null });
    tabs.push(nt);
    activeTabId = nt.id;
    loadTabDirectory(nt, nt.currentPath, false);
  };
  const restoreBtn = document.getElementById('btnRestoreTab');
  if (restoreBtn) {
    restoreBtn.onclick = () => {
      const last = closedTabs.pop();
      if (last) { tabs.push(last); activeTabId = last.id; renderAll(); }
    };
  }
  document.getElementById('btnSplitPane').onclick = () => {
    if (splitPaneTabId) {
      splitPaneTabId = null;
    } else {
      if (tabs.length < 2) {
        const nt = createTab({ rootId: getActiveTab()?.rootId || roots[0]?.rootId || null });
        tabs.push(nt);
        loadTabDirectory(nt, '', false);
      }
      splitPaneTabId = tabs.find((t) => t.id !== activeTabId)?.id || null;
    }
    renderWorkspace();
    renderTabBar();
  };
}

function closeTab(id) {
  if (tabs.length <= 1) return;
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const [removed] = tabs.splice(idx, 1);
  closedTabs.push(removed);
  if (splitPaneTabId === id) splitPaneTabId = null;
  if (activeTabId === id) {
    activeTabId = tabs[Math.max(0, idx - 1)].id;
  }
  renderAll();
}

function renderSidebar() {
  const sb = document.getElementById('sidebar');
  if (!sb) return;
  const tab = getActiveTab();

  const rootsHtml = roots.length
    ? roots.map((r) => `
      <div class="sidebar-item ${tab?.rootId === r.rootId ? 'active' : ''}" data-pick-root="${escapeHtml(r.rootId)}">
        <span style="display:flex;align-items:center;gap:6px;overflow:hidden;">
          ${icon('drive', 14)}
          <span style="overflow:hidden;text-overflow:ellipsis;">${escapeHtml(r.label)}</span>
        </span>
        <span class="brand-badge">${r.readOnly ? 'RO' : 'RW'}</span>
      </div>`).join('')
    : '<div style="color:var(--text-muted);font-size:12px;">No storage selected yet.</div>';

  const bookmarksHtml = store.state.bookmarks.map((b) => `
    <div class="sidebar-item" data-bm-root="${escapeHtml(b.rootId)}" data-bm-path="${escapeHtml(b.path)}">
      <span>${icon('star', 13)} ${escapeHtml(b.label)}</span>
    </div>`).join('') || '<div style="color:var(--text-muted);font-size:12px;">No bookmarks</div>';

  const presetsHtml = SOCIAL_MEDIA_PRESETS.slice(0, 6).map((p) => `
    <div class="sidebar-item" data-social-preset="${p.id}">
      <span>${escapeHtml(p.name)}</span>
    </div>`).join('');

  sb.innerHTML = `
    <div class="sidebar-section">
      <div class="sidebar-title">
        <span>Storage Devices</span>
        <button class="icon-btn" id="btnAddRoot" title="Authorize Folder / SSD">${icon('plus', 12)}</button>
      </div>
      ${rootsHtml}
    </div>
    <div class="sidebar-section">
      <div class="sidebar-title"><span>Bookmarks</span></div>
      ${bookmarksHtml}
    </div>
    <div class="sidebar-section">
      <div class="sidebar-title"><span>Social & Creator Filters</span></div>
      ${presetsHtml}
    </div>
    <div class="sidebar-section">
      <div class="sidebar-title"><span>Platform Mode</span></div>
      <div style="font-size:11px;color:var(--text-secondary);">
        Mode: <strong>${escapeHtml(adapter?.capabilities?.mode || 'unknown')}</strong><br>
        Write: <strong>${adapter?.capabilities?.canWrite ? 'Supported' : 'Read-Only'}</strong>
      </div>
    </div>
  `;

  document.getElementById('btnAddRoot').onclick = authorizeNewStorage;
  sb.querySelectorAll('[data-pick-root]').forEach((el) => {
    el.onclick = () => {
      tab.rootId = el.dataset.pickRoot;
      loadTabDirectory(tab, '', true);
    };
  });
  sb.querySelectorAll('[data-bm-root]').forEach((el) => {
    el.onclick = () => {
      tab.rootId = el.dataset.bmRoot;
      loadTabDirectory(tab, el.dataset.bmPath, true);
    };
  });
  sb.querySelectorAll('[data-social-preset]').forEach((el) => {
    el.onclick = () => {
      const preset = SOCIAL_MEDIA_PRESETS.find((p) => p.id === el.dataset.socialPreset);
      if (!preset || !tab) return;
      tab.searchResults = tab.entries.filter(preset.match);
      currentMode = 'explorer';
      renderAll();
      showToast(`Applied "${preset.name}" (${tab.searchResults.length} matches)`);
    };
  });
}

async function authorizeNewStorage() {
  try {
    if (adapter.capabilities.mode === 'desktop_server') {
      let added = null;
      try {
        added = await adapter.pickNativeRoot();
      } catch (e) {
        if (e.message && e.message.includes('cancelled')) return;
        const dirPath = window.prompt('Enter full local folder or SSD path (e.g. /Volumes/MySSD or /Users/...):');
        if (!dirPath) return;
        added = await adapter.addRoot(dirPath);
      }
      roots = await adapter.getRoots();
      const tab = getActiveTab();
      tab.rootId = added.rootId;
      showToast(`Authorized "${added.label}"`, 'success');
      await loadTabDirectory(tab, '', true);
    } else if (typeof adapter.pickDirectory === 'function') {
      const picked = await adapter.pickDirectory();
      roots = await adapter.getRoots();
      const tab = getActiveTab();
      tab.rootId = picked.rootId;
      showToast(`Authorized "${picked.label}" (${picked.readOnly ? 'Read-Only' : 'Read/Write'})`, 'success');
      await loadTabDirectory(tab, '', true);
    }
  } catch (err) {
    showToast(`Storage authorization failed: ${err.message}`, 'danger');
  }
}

function renderFilterPanel() {
  const fp = document.getElementById('filterPanel');
  if (!fp) return;
  if (!showFilterPanel || currentMode !== 'explorer') {
    fp.classList.add('hidden');
    return;
  }
  fp.classList.remove('hidden');
  const tab = getActiveTab();
  const fg = tab.filterGroup;

  const renderGroupHtml = (group, pathStr = 'root') => {
    const childrenHtml = group.children.map((ch, idx) => {
      const childPath = `${pathStr}.${idx}`;
      if (ch.type === 'group' || Array.isArray(ch.children)) {
        return renderGroupHtml(ch, childPath);
      }
      const fieldOpts = FILTER_FIELDS.map((f) => `<option value="${f.id}" ${ch.field === f.id ? 'selected' : ''}>${escapeHtml(f.label)}</option>`).join('');
      const ops = ['equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with', 'gt', 'lt', 'gte', 'lte', 'between', 'before', 'after', 'last_n_days', 'date_range', 'regex', 'matches_any', 'matches_all', 'exists', 'not_exists', 'is_empty', 'is_not_empty'];
      const opOpts = ops.map((o) => `<option value="${o}" ${ch.operator === o ? 'selected' : ''}>${o}</option>`).join('');
      return `<div class="filter-row" data-node="${childPath}">
        <select data-f-prop="field">${fieldOpts}</select>
        <select data-f-prop="operator">${opOpts}</select>
        <input type="text" data-f-prop="value" value="${escapeHtml(ch.value ?? '')}" placeholder="Value" style="width:130px;">
        ${['between', 'date_range'].includes(ch.operator) ? `<input type="text" data-f-prop="value2" value="${escapeHtml(ch.value2 ?? '')}" placeholder="End value" style="width:110px;">` : ''}
        ${ch.field === 'size' ? `<select data-f-prop="unit">${['B', 'KB', 'MB', 'GB', 'TB'].map((u) => `<option ${ch.unit === u ? 'selected' : ''}>${u}</option>`).join('')}</select>` : ''}
        <button class="danger" data-f-remove="${childPath}">×</button>
      </div>`;
    }).join('');

    return `<div class="filter-group" data-group="${pathStr}">
      <div style="display:flex;align-items:center;gap:8px;">
        <strong>Group</strong>
        <select data-g-logic="${pathStr}">
          ${['AND', 'OR', 'NOT'].map((l) => `<option ${group.logic === l ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <button data-g-add-cond="${pathStr}">+ Condition</button>
        <button data-g-add-group="${pathStr}">+ Nested Group</button>
        ${pathStr !== 'root' ? `<button class="danger" data-f-remove="${pathStr}">Remove Group</button>` : ''}
      </div>
      ${childrenHtml}
    </div>`;
  };

  const BUILTIN_FILTER_PRESETS = [
    {
      id: 'recap_2026_videos',
      name: '2026 Video Recap (.mp4, .mkv, .mov)',
      flatMode: true,
      sortConfigs: [{ field: 'createdAt', direction: 'asc' }],
      groupBy: 'created_month',
      filter: {
        type: 'group',
        logic: 'AND',
        children: [
          { field: 'extension', operator: 'matches_any', value: 'mp4, mkv, mov' },
          { field: 'createdAt', operator: 'date_range', value: '2026-01-01', value2: '2026-12-31' },
        ],
      },
    },
    {
      id: 'all_videos_flat',
      name: 'All Videos (.mp4, .mkv, .mov)',
      flatMode: true,
      sortConfigs: [{ field: 'createdAt', direction: 'desc' }],
      groupBy: 'created_month',
      filter: {
        type: 'group',
        logic: 'AND',
        children: [
          { field: 'extension', operator: 'matches_any', value: 'mp4, mkv, mov' },
        ],
      },
    },
  ];

  const allPresets = [...BUILTIN_FILTER_PRESETS, ...store.state.filterPresets];
  const presetOpts = allPresets.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');

  fp.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:6px;">
      <div><strong>Master Filter Builder</strong> <span style="color:var(--text-muted);font-size:11px;margin-left:8px;">${escapeHtml(formatFilterExpression(fg))}</span></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <select id="presetSelect" style="max-width:240px;">
          <option value="">-- Load Master Filter Preset --</option>
          ${presetOpts}
        </select>
        <button id="btnApplyPreset">Apply Preset</button>
        <button id="btnSaveFilterPreset">Save Preset</button>
        <button id="btnResetFilters">Reset All</button>
      </div>
    </div>
    ${renderGroupHtml(fg)}
  `;

  const resolveGroup = (pathStr) => {
    const parts = pathStr.split('.').slice(1);
    let cur = fg;
    for (const p of parts) cur = cur.children[Number(p)];
    return cur;
  };

  fp.querySelectorAll('[data-g-logic]').forEach((el) => {
    el.onchange = () => { resolveGroup(el.dataset.gLogic).logic = el.value; renderWorkspace(); renderFilterPanel(); };
  });
  fp.querySelectorAll('[data-g-add-cond]').forEach((el) => {
    el.onclick = () => {
      resolveGroup(el.dataset.gAddCond).children.push({ field: 'name', operator: 'contains', value: '', unit: 'MB' });
      renderFilterPanel();
    };
  });
  fp.querySelectorAll('[data-g-add-group]').forEach((el) => {
    el.onclick = () => {
      resolveGroup(el.dataset.gAddGroup).children.push({ type: 'group', logic: 'OR', children: [] });
      renderFilterPanel();
    };
  });
  fp.querySelectorAll('[data-f-remove]').forEach((el) => {
    el.onclick = () => {
      const parts = el.dataset.fRemove.split('.').slice(1);
      const idx = Number(parts.pop());
      let parent = fg;
      for (const p of parts) parent = parent.children[Number(p)];
      parent.children.splice(idx, 1);
      renderFilterPanel();
      renderWorkspace();
    };
  });
  fp.querySelectorAll('[data-node]').forEach((row) => {
    const parts = row.dataset.node.split('.').slice(1);
    let node = fg;
    for (const p of parts) node = node.children[Number(p)];
    row.querySelectorAll('[data-f-prop]').forEach((inp) => {
      inp.onchange = () => {
        node[inp.dataset.fProp] = inp.value;
        renderFilterPanel();
        renderWorkspace();
      };
    });
  });
  document.getElementById('btnApplyPreset').onclick = async () => {
    const pid = document.getElementById('presetSelect').value;
    const preset = allPresets.find((p) => p.id === pid);
    if (!preset) return;
    tab.filterGroup = structuredClone(preset.filter);
    if (preset.sortConfigs) tab.sortConfigs = structuredClone(preset.sortConfigs);
    if (preset.groupBy) tab.groupBy = preset.groupBy;
    if (preset.flatMode && !tab.flatMode) {
      await toggleFlatMode(tab, true);
    }
    syncModebarControls(tab);
    renderFilterPanel();
    renderWorkspace();
    renderStatusBar();
    showToast(`Applied "${preset.name}"`, 'success');
  };
  document.getElementById('btnResetFilters').onclick = () => {
    tab.filterGroup = { type: 'group', logic: 'AND', children: [] };
    renderFilterPanel();
    renderWorkspace();
  };
  document.getElementById('btnSaveFilterPreset').onclick = () => {
    const name = window.prompt('Preset name:');
    if (!name) return;
    store.state.filterPresets.push({ id: `fp_${Date.now()}`, name, filter: structuredClone(fg) });
    store.save();
    showToast(`Saved filter preset "${name}"`, 'success');
  };
}

function renderExplorerPane(tab, paneEl) {
  if (tab.isLoading) {
    paneEl.innerHTML = `<div class="empty-state">
      <div>Loading directory contents...</div>
    </div>`;
    return;
  }
  if (!tab.rootId) {
    paneEl.innerHTML = `<div class="empty-state">
      ${icon('drive', 40)}
      <h3 style="margin:0;">Select a Storage Device or Folder</h3>
      <p style="max-width:440px;margin:0;">Authorize your external USB-C SSD, SD card, or local directory to browse, search, filter, preview, organise, and back up files offline.</p>
      <button class="primary" id="btnEmptyPick">${icon('plus', 14)} Authorize Folder / SSD</button>
    </div>`;
    const btn = paneEl.querySelector('#btnEmptyPick');
    if (btn) btn.onclick = authorizeNewStorage;
    return;
  }

  const items = getVisibleItems(tab);
  if (items.length === 0) {
    paneEl.innerHTML = `<div class="empty-state">
      ${icon('folder', 36)}
      <div>No files match the current directory or filters.</div>
    </div>`;
    return;
  }

  const grouped = groupItems(items, tab.groupBy);
  let html = '';

  for (const [groupName, groupList] of grouped.entries()) {
    if (tab.groupBy !== 'none') {
      html += `<div style="font-weight:700;padding:8px 4px 4px;color:var(--accent);">${escapeHtml(groupName)} (${groupList.length})</div>`;
    }

    if (tab.viewMode === 'grid' || tab.viewMode === 'gallery' || tab.viewMode === 'media') {
      html += `<div class="file-grid">`;
      for (const item of groupList.slice(0, 500)) {
        const sel = tab.selectedPaths.has(item.relativePath) ? 'selected' : '';
        const res = item.metadata?.width && item.metadata?.height ? `${item.metadata.width}×${item.metadata.height}` : '';
        html += `<div class="file-card ${sel}" data-path="${escapeHtml(item.relativePath)}" data-dir="${item.isDirectory}">
          <div class="thumb-box">${categoryIcon(item)}</div>
          <div style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
          <div style="font-size:11px;color:var(--text-muted);display:flex;justify-content:space-between;">
            <span>${item.isDirectory ? 'Folder' : formatBytes(item.size)}</span>
            <span>${escapeHtml(res)}</span>
          </div>
        </div>`;
      }
      html += `</div>`;
    } else {
      html += `<table class="file-table">
        <thead><tr>
          <th style="width:28px;"><input type="checkbox" id="chkSelectAll"></th>
          <th data-sort="natural">Name</th>
          <th data-sort="path">Folder</th>
          <th data-sort="category">Type</th>
          <th data-sort="size">Size</th>
          <th data-sort="createdAt">Created</th>
          <th data-sort="modifiedAt">Modified</th>
          <th data-sort="resolution">Resolution</th>
        </tr></thead><tbody>`;
      for (const item of groupList.slice(0, 1000)) {
        const sel = tab.selectedPaths.has(item.relativePath) ? 'selected' : '';
        const res = item.metadata?.width && item.metadata?.height ? `${item.metadata.width}×${item.metadata.height}` : '—';
        const cre = item.createdAt ? new Date(item.createdAt).toLocaleString() : 'Unavailable';
        const mod = item.modifiedAt ? new Date(item.modifiedAt).toLocaleString() : 'Unavailable';
        const folderLabel = item.parentPath || '/';
        html += `<tr class="file-row ${sel}" data-path="${escapeHtml(item.relativePath)}" data-dir="${item.isDirectory}">
          <td><input type="checkbox" class="row-chk" ${sel ? 'checked' : ''}></td>
          <td title="${escapeHtml(item.relativePath)}"><span style="display:inline-flex;align-items:center;gap:6px;">${categoryIcon(item)} ${escapeHtml(item.name)}</span></td>
          <td title="${escapeHtml(folderLabel)}" style="color:var(--text-secondary);">${escapeHtml(folderLabel)}</td>
          <td>${escapeHtml(item.isDirectory ? 'Folder' : (item.extension?.toUpperCase() || item.category))}</td>
          <td>${item.isDirectory ? '—' : formatBytes(item.size)}</td>
          <td>${escapeHtml(cre)}</td>
          <td>${escapeHtml(mod)}</td>
          <td>${escapeHtml(res)}</td>
        </tr>`;
      }
      html += `</tbody></table>`;
    }
  }

  paneEl.innerHTML = html;

  const chkAll = paneEl.querySelector('#chkSelectAll');
  if (chkAll) {
    chkAll.onchange = () => {
      if (chkAll.checked) items.forEach((i) => tab.selectedPaths.add(i.relativePath));
      else tab.selectedPaths.clear();
      renderWorkspace();
      renderStatusBar();
    };
  }

  paneEl.querySelectorAll('[data-sort]').forEach((th) => {
    th.onclick = () => {
      const f = th.dataset.sort;
      const cur = tab.sortConfigs[0];
      const dir = cur && cur.field === f && cur.direction === 'asc' ? 'desc' : 'asc';
      tab.sortConfigs = [{ field: f, direction: dir }];
      renderWorkspace();
    };
  });

  paneEl.querySelectorAll('[data-path]').forEach((row) => {
    row.onclick = (e) => {
      const p = row.dataset.path;
      const isChk = e.target.classList.contains('row-chk');
      if (e.shiftKey && tab.lastSelectedPath) {
        const listPaths = items.map((i) => i.relativePath);
        const a = listPaths.indexOf(tab.lastSelectedPath);
        const b = listPaths.indexOf(p);
        if (a !== -1 && b !== -1) {
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) tab.selectedPaths.add(listPaths[i]);
        }
      } else if (e.ctrlKey || e.metaKey || isChk) {
        if (tab.selectedPaths.has(p)) tab.selectedPaths.delete(p);
        else tab.selectedPaths.add(p);
      } else {
        tab.selectedPaths.clear();
        tab.selectedPaths.add(p);
      }
      tab.lastSelectedPath = p;
      tab.activePreviewPath = p;
      renderWorkspace();
      renderInspector();
      renderStatusBar();
    };

    row.ondblclick = () => {
      const p = row.dataset.path;
      if (row.dataset.dir === 'true') {
        loadTabDirectory(tab, p, true);
      } else {
        tab.activePreviewPath = p;
        renderInspector(true);
      }
    };
  });
}

function renderWorkspace() {
  const area = document.getElementById('contentArea');
  if (!area) return;
  const tab = getActiveTab();

  if (currentMode === 'explorer') {
    area.innerHTML = `<div class="pane" id="primaryPane"></div>${splitPaneTabId ? '<div class="pane" id="secondaryPane"></div>' : ''}`;
    renderExplorerPane(tab, document.getElementById('primaryPane'));
    if (splitPaneTabId) {
      const tab2 = tabs.find((t) => t.id === splitPaneTabId);
      if (tab2) renderExplorerPane(tab2, document.getElementById('secondaryPane'));
    }
    return;
  }

  if (currentMode === 'creator') return renderCreatorView(area, tab);
  if (currentMode === 'organiser') return renderOrganiserView(area, tab);
  if (currentMode === 'rename') return renderBulkRenameView(area, tab);
  if (currentMode === 'duplicates') return renderDuplicatesView(area, tab);
  if (currentMode === 'analyser') return renderAnalyserView(area, tab);
  if (currentMode === 'backup') return renderBackupView(area, tab);
}

function renderCreatorView(area, tab) {
  const rootOpts = roots.map((r) => `<option value="${escapeHtml(r.rootId)}">${escapeHtml(r.label)}</option>`).join('');
  const tplOpts = DEFAULT_PROJECT_TEMPLATES.map((t) => `<option value="${t.id}">${escapeHtml(t.name)}</option>`).join('');
  area.innerHTML = `<div class="pane"><div class="studio-panel">
    <div class="grid-2">
      <div class="card">
        <h3>Create Project from Template</h3>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <input type="text" id="projName" placeholder="Project Name (e.g. Spiti_Ride_2026)">
          <select id="projTpl">${tplOpts}</select>
          <select id="projRoot">${rootOpts}</select>
          <button class="primary" id="btnCreateProj">Create Project Folder Structure</button>
        </div>
      </div>
      <div class="card">
        <h3>Footage Ingestion (Camera / SD Card → Project)</h3>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <label>Source Root: <select id="ingSrcRoot">${rootOpts}</select></label>
          <label>Destination Root: <select id="ingDstRoot">${rootOpts}</select></label>
          <input type="text" id="ingDstPath" placeholder="Destination folder (e.g. Projects/Spiti_Ride/01_Raw_Footage)">
          <label><input type="checkbox" id="ingSidecars" checked> Include sidecars (.LRF, .SRT, .THM, .DNG, .XMP)</label>
          <label><input type="checkbox" id="ingOrgDate" checked> Organise by Camera & Capture Date</label>
          <button class="primary" id="btnRunIngest">Plan & Execute Ingestion (Retains Originals)</button>
        </div>
        <div id="ingestReport" style="margin-top:10px;font-size:12px;"></div>
      </div>
    </div>
  </div></div>`;

  document.getElementById('btnCreateProj').onclick = async () => {
    const name = document.getElementById('projName').value.trim();
    const tpl = DEFAULT_PROJECT_TEMPLATES.find((t) => t.id === document.getElementById('projTpl').value);
    const rId = document.getElementById('projRoot').value;
    if (!name || !rId) return showToast('Enter project name and select storage', 'danger');
    try {
      const res = await createProjectFromTemplate(adapter, rId, tab.currentPath, name, tpl);
      showToast(`Created ${res.created.length} project folders at ${res.projectRoot}`, 'success');
      if (tab.rootId === rId) loadTabDirectory(tab, tab.currentPath, false);
    } catch (err) { showToast(err.message, 'danger'); }
  };

  document.getElementById('btnRunIngest').onclick = async () => {
    const srcRootId = document.getElementById('ingSrcRoot').value;
    const dstRootId = document.getElementById('ingDstRoot').value;
    const dstPath = document.getElementById('ingDstPath').value.trim();
    if (!srcRootId || !dstRootId) return showToast('Select source and destination roots', 'danger');
    const srcFiles = [];
    await adapter.walkDirectory(srcRootId, '', { onEntry: (e) => { srcFiles.push(e); } });
    const plan = planIngestion({
      sourceFiles: srcFiles,
      destProjectPath: dstPath,
      includeSidecars: document.getElementById('ingSidecars').checked,
      organiseByCameraAndDate: document.getElementById('ingOrgDate').checked,
    });
    const report = await executeIngestion({ plan, srcAdapter: adapter, dstAdapter: adapter, srcRootId, dstRootId });
    document.getElementById('ingestReport').innerHTML = `Imported: <strong>${report.importedCount}</strong> | Already Imported: <strong>${report.alreadyImportedCount}</strong> | Failed: <strong>${report.failedCount}</strong> | Originals Retained: <strong>Yes</strong>`;
    showToast(`Ingestion complete: ${report.importedCount} files imported`, 'success');
  };
}

function renderOrganiserView(area, tab) {
  const items = getVisibleItems(tab).filter((i) => !i.isDirectory);
  area.innerHTML = `<div class="pane"><div class="studio-panel">
    <div class="card">
      <h3>Smart File Organiser</h3>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
        <input type="text" id="orgTpl" value="{year}/{month}/{file_type}/{filename}" style="flex:1;min-width:260px;">
        <select id="orgMode"><option value="copy">Copy (Safe)</option><option value="move">Move</option></select>
        <input type="text" id="orgDest" placeholder="Destination subfolder (optional)">
        <button class="primary" id="btnOrgPreview">Dry-Run Preview</button>
        <button id="btnOrgExec" disabled>Execute Plan</button>
      </div>
      <div id="orgPreviewOut" style="font-size:12px;">Click "Dry-Run Preview" to inspect proposed paths for ${items.length} files.</div>
    </div>
  </div></div>`;

  let lastPlan = null;
  document.getElementById('btnOrgPreview').onclick = () => {
    lastPlan = planOrganisation({
      items,
      destinationRootPath: document.getElementById('orgDest').value.trim(),
      template: document.getElementById('orgTpl').value.trim(),
      mode: document.getElementById('orgMode').value,
    });
    document.getElementById('btnOrgExec').disabled = lastPlan.totalFiles === 0;
    const rows = lastPlan.operations.slice(0, 50).map((o) =>
      `<tr><td>${escapeHtml(o.sourcePath)}</td><td>→</td><td>${escapeHtml(o.destinationPath)}</td><td>${o.collision ? '<span style="color:var(--danger)">Collision</span>' : 'OK'}</td></tr>`
    ).join('');
    document.getElementById('orgPreviewOut').innerHTML = `
      <p>Files: <strong>${lastPlan.totalFiles}</strong> | Collisions: <strong>${lastPlan.collisions}</strong> | Est. Space Needed: <strong>${formatBytes(lastPlan.requiredBytes)}</strong></p>
      <table class="file-table"><thead><tr><th>Source</th><th></th><th>Proposed Destination</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
  };
  document.getElementById('btnOrgExec').onclick = () => {
    if (!lastPlan) return;
    opManager.enqueue({
      type: lastPlan.mode,
      sourceLabel: tab.currentPath || 'Root',
      destLabel: document.getElementById('orgDest').value || 'Organised',
      adapter,
      tasks: lastPlan.operations.map((o) => ({
        srcRootId: tab.rootId,
        srcPath: o.sourcePath,
        destRootId: tab.rootId,
        destPath: o.destinationPath,
        size: o.size,
        isDirectory: false,
      })),
    });
    showOpDrawer = true;
    renderOpDrawer();
    showToast('Organisation queued in Operation Manager', 'success');
  };
}

function renderBulkRenameView(area, tab) {
  const selected = getVisibleItems(tab).filter((i) => tab.selectedPaths.size === 0 || tab.selectedPaths.has(i.relativePath));
  area.innerHTML = `<div class="pane"><div class="studio-panel">
    <div class="card">
      <h3>Bulk Rename Engine (${selected.length} items)</h3>
      <div class="grid-2" style="margin-bottom:10px;">
        <input type="text" id="rnFind" placeholder="Find">
        <input type="text" id="rnReplace" placeholder="Replace">
        <input type="text" id="rnPrefix" placeholder="Prefix">
        <input type="text" id="rnSuffix" placeholder="Suffix">
        <select id="rnCase">
          <option value="none">Case: Unchanged</option>
          <option value="lower">lowercase</option>
          <option value="upper">UPPERCASE</option>
          <option value="title">Title Case</option>
          <option value="snake">snake_case</option>
          <option value="camel">camelCase</option>
        </select>
        <input type="text" id="rnTpl" placeholder="Template e.g. {date}_{camera}_{num}">
      </div>
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;">
        <label><input type="checkbox" id="rnRegex"> Use Regex</label>
        <label><input type="checkbox" id="rnSeq"> Sequential #</label>
        <input type="number" id="rnStart" value="1" style="width:70px;" title="Start">
        <input type="number" id="rnPad" value="3" style="width:70px;" title="Padding">
        <button class="primary" id="btnRnApply">Apply Rename</button>
        ${lastBulkRenameRollback ? `<button id="btnRnRollback">Rollback Last Rename</button>` : ''}
      </div>
      <div id="rnPreview"></div>
    </div>
  </div></div>`;

  const getCfg = () => ({
    find: document.getElementById('rnFind').value,
    replace: document.getElementById('rnReplace').value,
    prefix: document.getElementById('rnPrefix').value,
    suffix: document.getElementById('rnSuffix').value,
    changeCase: document.getElementById('rnCase').value,
    template: document.getElementById('rnTpl').value,
    useRegex: document.getElementById('rnRegex').checked,
    sequence: {
      enabled: document.getElementById('rnSeq').checked,
      start: Number(document.getElementById('rnStart').value) || 1,
      pad: Number(document.getElementById('rnPad').value) || 3,
      position: 'suffix',
    },
  });

  let currentPlan = null;
  const updatePreview = () => {
    const siblings = new Map([[tab.currentPath, new Set(tab.entries.map((e) => e.name))]]);
    currentPlan = planBulkRename(selected, getCfg(), siblings);
    const rows = currentPlan.entries.slice(0, 100).map((e) =>
      `<tr><td>${escapeHtml(e.oldName)}</td><td>→</td><td>${escapeHtml(e.newName)}</td><td>${e.conflict ? `<span style="color:var(--danger)">${escapeHtml(e.conflictReason)}</span>` : (e.changed ? 'Ready' : 'Unchanged')}</td></tr>`
    ).join('');
    document.getElementById('rnPreview').innerHTML = `<table class="file-table"><thead><tr><th>Before</th><th></th><th>After</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
  };
  area.querySelectorAll('input, select').forEach((el) => { el.oninput = updatePreview; });
  updatePreview();

  document.getElementById('btnRnApply').onclick = async () => {
    if (!currentPlan || currentPlan.hasConflicts) {
      return showToast('Resolve filename conflicts before renaming.', 'danger');
    }
    const res = await executeBulkRename(adapter, tab.rootId, currentPlan.entries);
    lastBulkRenameRollback = res.succeeded;
    showToast(`Renamed ${res.succeeded.length} files (${res.failed.length} failed)`, res.failed.length ? 'danger' : 'success');
    loadTabDirectory(tab, tab.currentPath, false);
  };
  const rbBtn = document.getElementById('btnRnRollback');
  if (rbBtn) {
    rbBtn.onclick = async () => {
      const rb = await rollbackBulkRename(adapter, lastBulkRenameRollback);
      lastBulkRenameRollback = null;
      showToast(`Rolled back ${rb.reverted.length} files`, 'success');
      loadTabDirectory(tab, tab.currentPath, false);
    };
  }
}

function renderDuplicatesView(area, tab) {
  area.innerHTML = `<div class="pane"><div class="studio-panel">
    <div class="card">
      <h3>Duplicate Detection</h3>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <select id="dupStrategy">
          <option value="full_hash">Exact (Full SHA-256 Hash)</option>
          <option value="partial_hash">Fast (Partial Content Hash)</option>
          <option value="name_size">Potential (Same Name & Size)</option>
          <option value="size">Potential (Same Size)</option>
          <option value="name">Potential (Same Name)</option>
          <option value="metadata">Potential (Same Capture Metadata)</option>
        </select>
        <button class="primary" id="btnScanDups">Scan Current Directory Recursively</button>
      </div>
      <div id="dupOut" style="margin-top:12px;"></div>
    </div>
  </div></div>`;

  const renderDupResults = () => {
    const out = document.getElementById('dupOut');
    if (!duplicateResult) return;
    if (duplicateResult.totalGroups === 0) {
      out.innerHTML = '<p>No duplicates found.</p>';
      return;
    }
    out.innerHTML = `<p>Found <strong>${duplicateResult.totalGroups}</strong> groups (${duplicateResult.totalDuplicateFiles} files, <strong>${formatBytes(duplicateResult.totalWastedBytes)}</strong> reclaimable)</p>` +
      duplicateResult.groups.slice(0, 50).map((g) => `
        <div class="filter-group">
          <div><strong>${g.matchType.toUpperCase()}</strong> — ${g.count} files (${formatBytes(g.wastedBytes)} waste)</div>
          ${g.files.map((f) => `<div style="font-size:12px;padding:2px 0;">${escapeHtml(f.relativePath)} (${formatBytes(f.size)})</div>`).join('')}
        </div>`).join('');
  };
  renderDupResults();

  document.getElementById('btnScanDups').onclick = async () => {
    if (!tab.rootId) return showToast('Select a storage first', 'danger');
    const all = [];
    await adapter.walkDirectory(tab.rootId, tab.currentPath, { onEntry: (e) => { all.push(e); } });
    duplicateResult = await findDuplicates({
      items: all,
      strategy: document.getElementById('dupStrategy').value,
      adapter,
    });
    renderDupResults();
  };
}

function renderAnalyserView(area, tab) {
  area.innerHTML = `<div class="pane"><div class="studio-panel">
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <h3 style="margin:0;">Storage Analyser</h3>
        <div style="display:flex;gap:8px;">
          <button class="primary" id="btnRunAnalysis">Scan & Analyse Storage</button>
          <button id="btnExportAnalysis" ${storageAnalysis ? '' : 'disabled'}>Export HTML Report</button>
        </div>
      </div>
      <div id="analyserOut">Click "Scan & Analyse Storage" to inspect disk usage, largest files/folders, and media breakdown.</div>
    </div>
  </div></div>`;

  const draw = () => {
    const out = document.getElementById('analyserOut');
    if (!storageAnalysis) return;
    const s = storageAnalysis;
    const rects = computeTreemapRects(s.byCategory.map((c) => ({ name: c.category, bytes: c.bytes })), 760, 140);
    const colors = ['#3b82f6', '#22c55e', '#f59e0b', '#a855f7', '#ef4444', '#06b6d4', '#6b7280'];
    const svg = `<svg viewBox="0 0 760 140" style="width:100%;height:140px;border-radius:6px;overflow:hidden;margin:10px 0;">
      ${rects.map((r, idx) => `<g><rect x="${r.x}" y="${r.y}" width="${Math.max(1, r.w)}" height="${Math.max(1, r.h)}" fill="${colors[idx % colors.length]}" stroke="#0d1017"/><text x="${r.x + 6}" y="${r.y + 18}" fill="#fff" font-size="11">${escapeHtml(r.name)} (${formatBytes(r.bytes)})</text></g>`).join('')}
    </svg>`;

    out.innerHTML = `
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:10px;">
        <div class="card">Scanned: <strong>${formatBytes(s.storage.scannedBytes)}</strong></div>
        <div class="card">Files: <strong>${s.counts.files}</strong></div>
        <div class="card">Folders: <strong>${s.counts.folders}</strong> (${s.counts.emptyFolders} empty)</div>
      </div>
      ${svg}
      <div class="grid-2">
        <div><strong>Largest Files</strong>${s.largestFiles.slice(0, 10).map((f) => `<div style="font-size:12px;padding:3px 0;">${escapeHtml(f.name)} — <strong>${formatBytes(f.size)}</strong></div>`).join('')}</div>
        <div><strong>Largest Directories</strong>${s.largestDirectories.slice(0, 10).map((d) => `<div style="font-size:12px;padding:3px 0;">${escapeHtml(d.path)} — <strong>${formatBytes(d.bytes)}</strong></div>`).join('')}</div>
      </div>`;
  };
  draw();

  document.getElementById('btnRunAnalysis').onclick = async () => {
    if (!tab.rootId) return showToast('Select a storage first', 'danger');
    const all = [];
    await adapter.walkDirectory(tab.rootId, tab.currentPath, { onEntry: (e) => { all.push(e); } });
    const info = adapter.capabilities.canGetStorageInfo ? await adapter.getStorageInfo(tab.rootId).catch(() => null) : null;
    storageAnalysis = analyseStorage({ items: all, storageInfo: info, duplicateResult });
    renderAnalyserView(area, tab);
  };
  const expBtn = document.getElementById('btnExportAnalysis');
  if (expBtn) {
    expBtn.onclick = () => {
      if (!storageAnalysis) return;
      const html = exportToStandaloneHtml(
        'Storage Analysis Report',
        storageAnalysis.largestFiles.map((f) => ({ Name: f.name, Path: f.relativePath, Size: formatBytes(f.size), Category: f.category })),
        ['Name', 'Path', 'Size', 'Category'],
        [['Total Scanned', formatBytes(storageAnalysis.storage.scannedBytes)], ['Files', storageAnalysis.counts.files], ['Empty Folders', storageAnalysis.counts.emptyFolders]]
      );
      triggerDownload('storage-analysis.html', html, 'text/html');
    };
  }
}

function renderBackupView(area) {
  const rootOpts = roots.map((r) => `<option value="${escapeHtml(r.rootId)}">${escapeHtml(r.label)}</option>`).join('');
  area.innerHTML = `<div class="pane"><div class="studio-panel">
    <div class="card">
      <h3>Backup & Verification Manager</h3>
      <div class="grid-2" style="margin-bottom:10px;">
        <label>Source: <select id="bakSrc">${rootOpts}</select></label>
        <label>Destination: <select id="bakDst">${rootOpts}</select></label>
        <label>Mode: <select id="bakMode"><option value="incremental">Incremental</option><option value="full">Full</option><option value="camera">Camera Footage Only</option></select></label>
        <input type="text" id="bakDstPath" placeholder="Destination subfolder (e.g. Backups/2026)">
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <label><input type="checkbox" id="bakVerify" checked> Streaming Checksum Verification</label>
        <button id="btnBakDry">Dry-Run Compare</button>
        <button class="primary" id="btnBakExec">Run Verified Backup</button>
      </div>
      <div id="bakOut" style="margin-top:12px;font-size:12px;"></div>
    </div>
  </div></div>`;

  const runBak = async (dryRun) => {
    const srcRootId = document.getElementById('bakSrc').value;
    const dstRootId = document.getElementById('bakDst').value;
    const destBasePath = document.getElementById('bakDstPath').value.trim();
    if (!srcRootId || !dstRootId) return showToast('Select source and destination', 'danger');
    const srcFiles = [];
    const dstFiles = [];
    await adapter.walkDirectory(srcRootId, '', { onEntry: (e) => { srcFiles.push(e); } });
    await adapter.walkDirectory(dstRootId, destBasePath, { onEntry: (e) => { dstFiles.push(e); } }).catch(() => {});
    const res = await executeBackup({
      mode: document.getElementById('bakMode').value,
      sourceFiles: srcFiles,
      destFiles: dstFiles,
      srcAdapter: adapter,
      dstAdapter: adapter,
      srcRootId,
      dstRootId,
      destBasePath,
      verifyChecksums: document.getElementById('bakVerify').checked,
      dryRun,
    });
    if (dryRun) {
      document.getElementById('bakOut').innerHTML = `Missing: <strong>${res.comparison.summary.missingCount}</strong> | Changed: <strong>${res.comparison.summary.changedCount}</strong> | Unchanged: <strong>${res.comparison.summary.unchangedCount}</strong> | Dest-Only (Kept Safe): <strong>${res.comparison.summary.destinationOnlyCount}</strong>`;
    } else {
      document.getElementById('bakOut').innerHTML = `Copied: <strong>${res.manifest.stats.copiedCount}</strong> | Verified: <strong>${res.manifest.stats.verifiedCount}</strong> | Failed: <strong>${res.manifest.stats.failedCount}</strong>`;
      showToast('Backup completed & verified', 'success');
    }
  };
  document.getElementById('btnBakDry').onclick = () => runBak(true);
  document.getElementById('btnBakExec').onclick = () => runBak(false);
}

async function renderInspector(openMobile = false) {
  const ins = document.getElementById('inspector');
  if (!ins) return;
  if (openMobile) ins.classList.add('open');

  const tab = getActiveTab();
  const item = tab?.entries.find((i) => i.relativePath === tab.activePreviewPath)
    || tab?.searchResults?.find((i) => i.relativePath === tab.activePreviewPath);

  if (!item) {
    ins.innerHTML = `<div class="empty-state" style="padding:24px;">
      ${icon('eye', 28)}
      <div>Select a file to preview and inspect metadata</div>
    </div>`;
    return;
  }

  const cm = store.getCreatorMeta(tab.rootId, item.relativePath) || {};
  const labelOpts = COLOUR_LABELS.map((c) => `<option value="${c.id}" ${cm.colourLabel === c.id ? 'selected' : ''}>${escapeHtml(c.label)}</option>`).join('');
  const wfOpts = ['', ...DEFAULT_WORKFLOW_CATEGORIES].map((w) => `<option value="${escapeHtml(w)}" ${cm.workflowCategory === w ? 'selected' : ''}>${escapeHtml(w || 'None')}</option>`).join('');

  ins.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(item.name)}</strong>
      <button class="mobile-only icon-btn" id="btnCloseIns">×</button>
    </div>
    <div class="preview-box" id="previewMediaBox">Loading preview...</div>
    <div id="previewControls" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;"></div>
    <div class="prop-grid" style="margin-bottom:12px;">
      <div class="prop-k">Type</div><div class="prop-v">${escapeHtml(item.category)} (${escapeHtml(item.mimeType)})</div>
      <div class="prop-k">Size</div><div class="prop-v">${item.isDirectory ? 'Folder' : formatBytes(item.size)}</div>
      <div class="prop-k">Path</div><div class="prop-v">${escapeHtml(item.relativePath)}</div>
      <div class="prop-k">Modified</div><div class="prop-v">${item.modifiedAt ? escapeHtml(new Date(item.modifiedAt).toLocaleString()) : 'Unavailable'}</div>
      <div class="prop-k">Resolution</div><div class="prop-v" id="propRes">${item.metadata?.width ? `${item.metadata.width}×${item.metadata.height}` : 'Unavailable'}</div>
      <div class="prop-k">Duration</div><div class="prop-v" id="propDur">${item.metadata?.duration != null ? `${item.metadata.duration}s` : 'Unavailable'}</div>
      <div class="prop-k">Camera</div><div class="prop-v">${escapeHtml([item.metadata?.cameraMake, item.metadata?.cameraModel].filter(Boolean).join(' ') || item.metadata?.cameraSource || 'Unavailable')}</div>
      <div class="prop-k">Checksum</div><div class="prop-v" id="propHash"><button id="btnCalcHash">Compute SHA-256</button></div>
    </div>
    <div class="card" style="padding:10px;">
      <strong style="display:block;margin-bottom:6px;">Creator Metadata (Portable)</strong>
      <div style="display:flex;flex-direction:column;gap:6px;">
        <label>Workflow: <select id="cmWorkflow">${wfOpts}</select></label>
        <label>Label: <select id="cmLabel">${labelOpts}</select></label>
        <label>Rating (0–5): <input type="number" id="cmRating" min="0" max="5" value="${cm.rating || 0}" style="width:60px;"></label>
        <input type="text" id="cmTags" placeholder="Tags (comma separated)" value="${escapeHtml((cm.tags || []).join(', '))}">
        <textarea id="cmNotes" rows="2" placeholder="Creator notes...">${escapeHtml(cm.notes || '')}</textarea>
        <button id="btnSaveCreatorMeta">Save Creator Metadata</button>
      </div>
    </div>
  `;

  const closeBtn = document.getElementById('btnCloseIns');
  if (closeBtn) closeBtn.onclick = () => ins.classList.remove('open');

  document.getElementById('btnCalcHash').onclick = async () => {
    const el = document.getElementById('propHash');
    el.textContent = 'Computing...';
    try {
      const h = await adapter.computeHash(tab.rootId, item.relativePath, { mode: 'full' });
      el.textContent = h.slice(0, 16) + '…';
      el.title = h;
    } catch (e) { el.textContent = e.message; }
  };

  document.getElementById('btnSaveCreatorMeta').onclick = () => {
    const updated = store.setCreatorMeta(tab.rootId, item.relativePath, {
      workflowCategory: document.getElementById('cmWorkflow').value,
      colourLabel: document.getElementById('cmLabel').value,
      rating: Number(document.getElementById('cmRating').value) || 0,
      tags: document.getElementById('cmTags').value.split(',').map((s) => s.trim()).filter(Boolean),
      notes: document.getElementById('cmNotes').value,
    });
    item.creator = updated;
    showToast('Saved creator metadata', 'success');
  };

  // Load actual preview safely
  const box = document.getElementById('previewMediaBox');
  const ctrls = document.getElementById('previewControls');
  if (previewState.objectUrl) { URL.revokeObjectURL(previewState.objectUrl); previewState.objectUrl = null; }
  previewState.zoom = 1; previewState.rotate = 0;

  if (item.isDirectory) {
    box.innerHTML = icon('folder', 48);
    return;
  }

  try {
    let mediaUrl = adapter.getStreamUrl ? adapter.getStreamUrl(tab.rootId, item.relativePath) : null;
    if (!mediaUrl && adapter.getFileBlob && ['image', 'video', 'audio'].includes(item.category)) {
      const blob = await adapter.getFileBlob(tab.rootId, item.relativePath);
      mediaUrl = URL.createObjectURL(blob);
      previewState.objectUrl = mediaUrl;
    }

    if (item.category === 'image' && mediaUrl) {
      box.innerHTML = `<img id="pvImg" src="${escapeHtml(mediaUrl)}" alt="${escapeHtml(item.name)}">`;
      ctrls.innerHTML = `<button id="pvZoomIn">+</button><button id="pvZoomOut">-</button><button id="pvRotate">↻ 90°</button>`;
      const updateImg = () => {
        const img = document.getElementById('pvImg');
        if (img) img.style.transform = `scale(${previewState.zoom}) rotate(${previewState.rotate}deg)`;
      };
      document.getElementById('pvZoomIn').onclick = () => { previewState.zoom += 0.25; updateImg(); };
      document.getElementById('pvZoomOut').onclick = () => { previewState.zoom = Math.max(0.25, previewState.zoom - 0.25); updateImg(); };
      document.getElementById('pvRotate').onclick = () => { previewState.rotate = (previewState.rotate + 90) % 360; updateImg(); };
    } else if (item.category === 'video' && mediaUrl) {
      const fmtTime = (sec) => {
        if (!Number.isFinite(sec) || sec < 0) return '00:00';
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
      };
      box.innerHTML = `<video id="pvVid" src="${escapeHtml(mediaUrl)}" controls playsinline preload="metadata"></video>`;
      ctrls.innerHTML = `
        <div class="seek-bar-wrap">
          <span id="pvTimeCur">00:00</span>
          <input type="range" id="pvSeek" min="0" max="1000" value="0" step="1" aria-label="Video seek slider">
          <span id="pvTimeDur">00:00</span>
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;width:100%;align-items:center;">
          <button id="pvPlayPause">Play</button>
          <button id="pvSkipBack">-5s</button>
          <button id="pvSkipFwd">+5s</button>
          <button id="pvStepBack">-1f</button>
          <button id="pvStepFwd">+1f</button>
          <select id="pvSpeed">
            <option value="0.25">0.25x</option>
            <option value="0.5">0.5x</option>
            <option value="1" selected>1x</option>
            <option value="1.5">1.5x</option>
            <option value="2">2x</option>
          </select>
          <button id="pvFullscreen">⛶ Full</button>
          <span id="pvResBadge" style="margin-left:auto;font-size:11px;color:var(--text-muted);"></span>
        </div>`;
      const vid = document.getElementById('pvVid');
      const seek = document.getElementById('pvSeek');
      const timeCur = document.getElementById('pvTimeCur');
      const timeDur = document.getElementById('pvTimeDur');
      const playBtn = document.getElementById('pvPlayPause');
      let scrubbing = false;

      vid.onloadedmetadata = () => {
        timeDur.textContent = fmtTime(vid.duration);
        if (vid.videoWidth && vid.videoHeight) {
          const resStr = `${vid.videoWidth}×${vid.videoHeight}`;
          document.getElementById('pvResBadge').textContent = resStr;
          const propRes = document.getElementById('propRes');
          if (propRes) propRes.textContent = resStr;
        }
        if (Number.isFinite(vid.duration)) {
          const propDur = document.getElementById('propDur');
          if (propDur) propDur.textContent = `${vid.duration.toFixed(2)}s`;
        }
      };
      vid.ontimeupdate = () => {
        if (!scrubbing && vid.duration > 0) {
          seek.value = Math.round((vid.currentTime / vid.duration) * 1000);
          timeCur.textContent = fmtTime(vid.currentTime);
        }
      };
      vid.onplay = () => { playBtn.textContent = 'Pause'; };
      vid.onpause = () => { playBtn.textContent = 'Play'; };

      seek.oninput = () => {
        scrubbing = true;
        if (vid.duration > 0) {
          const target = (Number(seek.value) / 1000) * vid.duration;
          timeCur.textContent = fmtTime(target);
          vid.currentTime = target;
        }
      };
      seek.onchange = () => { scrubbing = false; };

      playBtn.onclick = () => { if (vid.paused) vid.play(); else vid.pause(); };
      document.getElementById('pvSkipBack').onclick = () => { vid.currentTime = Math.max(0, vid.currentTime - 5); };
      document.getElementById('pvSkipFwd').onclick = () => { vid.currentTime = Math.min(vid.duration || vid.currentTime + 5, vid.currentTime + 5); };
      document.getElementById('pvStepBack').onclick = () => { vid.pause(); vid.currentTime = Math.max(0, vid.currentTime - 1 / 30); };
      document.getElementById('pvStepFwd').onclick = () => { vid.pause(); vid.currentTime += 1 / 30; };
      document.getElementById('pvSpeed').onchange = (e) => { vid.playbackRate = Number(e.target.value); };
      document.getElementById('pvFullscreen').onclick = () => { if (vid.requestFullscreen) vid.requestFullscreen(); };
    } else if (item.category === 'audio' && mediaUrl) {
      box.innerHTML = `<audio src="${escapeHtml(mediaUrl)}" controls style="width:92%;"></audio>`;
    } else if (item.category === 'document' && adapter.readTextSlice) {
      const text = await adapter.readTextSlice(tab.rootId, item.relativePath, 0, 32768);
      if (item.extension === 'html' || item.extension === 'svg') {
        box.innerHTML = `<div style="padding:8px;overflow:auto;width:100%;height:100%;">${sanitizePreviewHtml(text)}</div>`;
      } else {
        box.innerHTML = `<pre style="margin:0;padding:8px;overflow:auto;width:100%;height:100%;font-size:11px;font-family:var(--font-mono);white-space:pre-wrap;">${escapeHtml(text)}</pre>`;
      }
    } else {
      box.innerHTML = `<div style="text-align:center;padding:12px;">${categoryIcon(item)}<div style="margin-top:6px;">Preview not available for .${escapeHtml(item.extension || 'file')}</div></div>`;
    }
  } catch (err) {
    box.innerHTML = `<div style="padding:12px;color:var(--danger);">Preview error: ${escapeHtml(err.message)}</div>`;
  }
}

function renderOpDrawer() {
  const drawer = document.getElementById('opDrawer');
  if (!drawer) return;
  if (!showOpDrawer) {
    drawer.classList.add('hidden');
    return;
  }
  drawer.classList.remove('hidden');
  const ops = opManager.operations;
  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
      <strong>Background Operations (${ops.length})</strong>
      <div style="display:flex;gap:6px;">
        <button id="btnOpClear">Clear Completed</button>
        <button id="btnOpHide">Hide</button>
      </div>
    </div>
    ${ops.length === 0 ? '<div style="color:var(--text-muted);">No active operations.</div>' : ops.map((op) => `
      <div class="card" style="padding:8px;margin-bottom:6px;">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
          <span><strong>${escapeHtml(op.type.toUpperCase())}</strong> ${escapeHtml(op.source)} → ${escapeHtml(op.destination)}</span>
          <span>${op.completedFiles}/${op.totalFiles} • ${op.percentage}% • ${formatBytes(op.speedBytesPerSec)}/s • ${op.status}</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" style="width:${op.percentage}%;"></div></div>
        <div style="display:flex;gap:6px;margin-top:6px;">
          ${op.status === 'running' ? `<button data-op-pause="${op.id}">Pause</button>` : ''}
          ${op.status === 'paused' ? `<button data-op-resume="${op.id}">Resume</button>` : ''}
          ${['running', 'paused', 'queued'].includes(op.status) ? `<button class="danger" data-op-cancel="${op.id}">Cancel</button>` : ''}
          ${op.failedFiles > 0 ? `<button data-op-retry="${op.id}">Retry Failed</button>` : ''}
        </div>
      </div>`).join('')}
  `;
  document.getElementById('btnOpHide').onclick = () => { showOpDrawer = false; renderOpDrawer(); };
  document.getElementById('btnOpClear').onclick = () => opManager.clearCompleted();
  drawer.querySelectorAll('[data-op-pause]').forEach((b) => { b.onclick = () => opManager.pause(b.dataset.opPause); });
  drawer.querySelectorAll('[data-op-resume]').forEach((b) => { b.onclick = () => opManager.resume(b.dataset.opResume); });
  drawer.querySelectorAll('[data-op-cancel]').forEach((b) => { b.onclick = () => opManager.cancel(b.dataset.opCancel); });
  drawer.querySelectorAll('[data-op-retry]').forEach((b) => { b.onclick = () => opManager.retryFailed(b.dataset.opRetry); });
}

function renderStatusBar() {
  const sb = document.getElementById('statusBar');
  if (!sb) return;
  const tab = getActiveTab();
  const visible = tab ? getVisibleItems(tab) : [];
  const selected = visible.filter((i) => tab?.selectedPaths.has(i.relativePath));
  const selBytes = selected.reduce((s, i) => s + (i.isDirectory ? 0 : (i.size || 0)), 0);
  const activeOps = opManager.operations.filter((o) => o.status === 'running' || o.status === 'queued').length;

  sb.innerHTML = `
    <div>${visible.length} items | Selected: <strong>${selected.length}</strong> (${formatBytes(selBytes)})</div>
    <div style="display:flex;gap:10px;align-items:center;">
      ${searchProgress ? `<span>Scanning: ${searchProgress.filesScanned} files (${searchProgress.matchingFiles} matches)</span>` : ''}
      <button id="btnToggleOps" style="padding:2px 8px;font-size:11px;">Operations (${activeOps} active)</button>
    </div>
  `;
  document.getElementById('btnToggleOps').onclick = () => { showOpDrawer = !showOpDrawer; renderOpDrawer(); };
}

function syncModebarControls(tab) {
  const flatBtn = document.getElementById('btnFlatView');
  if (flatBtn) {
    flatBtn.textContent = tab?.flatMode ? 'Flat: On' : 'Flat: Off';
    flatBtn.classList.toggle('primary', Boolean(tab?.flatMode));
  }
  const sortSel = document.getElementById('sortBySelect');
  if (sortSel && tab?.sortConfigs?.[0]) {
    const val = `${tab.sortConfigs[0].field}:${tab.sortConfigs[0].direction}`;
    if ([...sortSel.options].some((o) => o.value === val)) sortSel.value = val;
  }
  const groupSel = document.getElementById('groupBySelect');
  if (groupSel && tab) groupSel.value = tab.groupBy || 'none';
  const viewSel = document.getElementById('viewModeSelect');
  if (viewSel && tab) viewSel.value = tab.viewMode || 'table';
}

async function toggleFlatMode(tab, forceEnable = null) {
  if (!tab || !tab.rootId) return;
  const enable = forceEnable !== null ? forceEnable : !tab.flatMode;
  tab.flatMode = enable;
  if (!enable) {
    tab.searchResults = null;
    syncModebarControls(tab);
    renderAll();
    return;
  }
  tab.isLoading = true;
  syncModebarControls(tab);
  renderWorkspace();
  try {
    const all = [];
    await adapter.walkDirectory(tab.rootId, tab.currentPath, {
      recursive: true,
      onEntry: (entry) => {
        const cm = store.getCreatorMeta(tab.rootId, entry.relativePath);
        if (cm) entry.creator = cm;
        all.push(entry);
      },
    });
    tab.searchResults = all;
  } catch (err) {
    showToast(`Flat scan failed: ${err.message}`, 'danger');
  } finally {
    tab.isLoading = false;
  }
  renderAll();
}

function renderAll() {
  applyThemeAndDensity();
  syncModebarControls(getActiveTab());
  renderTopBar();
  renderTabBar();
  renderSidebar();
  renderFilterPanel();
  renderWorkspace();
  renderInspector();
  renderOpDrawer();
  renderStatusBar();
}

// --- Global Event Wiring ---
function wireEvents() {
  document.getElementById('btnMobileMenu').onclick = () => document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('btnBack').onclick = () => {
    const tab = getActiveTab();
    if (tab && tab.historyIndex > 0) {
      tab.historyIndex--;
      loadTabDirectory(tab, tab.history[tab.historyIndex], false);
    }
  };
  document.getElementById('btnForward').onclick = () => {
    const tab = getActiveTab();
    if (tab && tab.historyIndex < tab.history.length - 1) {
      tab.historyIndex++;
      loadTabDirectory(tab, tab.history[tab.historyIndex], false);
    }
  };
  document.getElementById('btnUp').onclick = () => {
    const tab = getActiveTab();
    if (tab && tab.currentPath) {
      const { parent } = splitRelativePath(tab.currentPath);
      loadTabDirectory(tab, parent, true);
    }
  };
  document.getElementById('btnRefresh').onclick = () => {
    const tab = getActiveTab();
    if (tab) loadTabDirectory(tab, tab.currentPath, false);
  };

  let searchTimer = null;
  document.getElementById('globalSearchInput').oninput = (e) => {
    const tab = getActiveTab();
    if (!tab) return;
    tab.searchQuery = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { renderWorkspace(); renderStatusBar(); }, 120);
  };

  document.getElementById('btnDeepSearch').onclick = async () => {
    const tab = getActiveTab();
    if (!tab?.rootId) return;
    if (activeSearchAbort) {
      activeSearchAbort.abort();
      activeSearchAbort = null;
      return;
    }
    activeSearchAbort = new AbortController();
    document.getElementById('btnDeepSearch').textContent = 'Stop';
    const { results } = await executeRecursiveSearch({
      adapter,
      roots: [{ rootId: tab.rootId, startPath: tab.currentPath }],
      queryConfig: { query: tab.searchQuery, mode: tab.searchMode, searchContent: false },
      signal: activeSearchAbort.signal,
      onProgress: (st) => { searchProgress = st; renderStatusBar(); },
    });
    activeSearchAbort = null;
    searchProgress = null;
    document.getElementById('btnDeepSearch').textContent = 'Deep Scan';
    tab.searchResults = results;
    renderAll();
  };

  document.getElementById('btnToggleFilters').onclick = () => { showFilterPanel = !showFilterPanel; renderFilterPanel(); };

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('[data-mode]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentMode = btn.dataset.mode;
      renderFilterPanel();
      renderWorkspace();
    };
  });

  document.getElementById('btnFlatView').onclick = () => toggleFlatMode(getActiveTab());
  document.getElementById('sortBySelect').onchange = (e) => {
    const tab = getActiveTab();
    if (!tab) return;
    const [field, direction] = e.target.value.split(':');
    tab.sortConfigs = [{ field, direction }];
    renderWorkspace();
  };
  document.getElementById('viewModeSelect').onchange = (e) => {
    const tab = getActiveTab();
    if (tab) { tab.viewMode = e.target.value; renderWorkspace(); }
  };
  document.getElementById('groupBySelect').onchange = (e) => {
    const tab = getActiveTab();
    if (tab) { tab.groupBy = e.target.value; renderWorkspace(); }
  };

  document.getElementById('btnNewFolder').onclick = async () => {
    const tab = getActiveTab();
    if (!tab?.rootId) return;
    const name = window.prompt('New folder name:');
    if (!name) return;
    try {
      await adapter.createDirectory(tab.rootId, joinRelativePath(tab.currentPath, name));
      loadTabDirectory(tab, tab.currentPath, false);
    } catch (e) { showToast(e.message, 'danger'); }
  };

  document.getElementById('btnCopySel').onclick = () => {
    const tab = getActiveTab();
    const items = getVisibleItems(tab).filter((i) => tab.selectedPaths.has(i.relativePath));
    if (!items.length) return;
    clipboard = { action: 'copy', rootId: tab.rootId, items };
    showToast(`Copied ${items.length} items to clipboard`);
  };

  document.getElementById('btnCutSel').onclick = () => {
    const tab = getActiveTab();
    const items = getVisibleItems(tab).filter((i) => tab.selectedPaths.has(i.relativePath));
    if (!items.length) return;
    clipboard = { action: 'cut', rootId: tab.rootId, items };
    showToast(`Cut ${items.length} items to clipboard`);
  };

  document.getElementById('btnPasteSel').onclick = () => {
    const tab = getActiveTab();
    if (!clipboard || !tab?.rootId) return;
    opManager.enqueue({
      type: clipboard.action === 'cut' ? 'move' : 'copy',
      sourceLabel: clipboard.rootId,
      destLabel: tab.currentPath || tab.rootId,
      adapter,
      tasks: clipboard.items.map((item) => ({
        srcRootId: clipboard.rootId,
        srcPath: item.relativePath,
        destRootId: tab.rootId,
        destPath: joinRelativePath(tab.currentPath, item.name),
        size: item.size || 0,
        isDirectory: item.isDirectory,
      })),
    });
    if (clipboard.action === 'cut') clipboard = null;
    showOpDrawer = true;
    renderOpDrawer();
    setTimeout(() => loadTabDirectory(tab, tab.currentPath, false), 300);
  };

  document.getElementById('btnDeleteSel').onclick = () => {
    const tab = getActiveTab();
    const items = getVisibleItems(tab).filter((i) => tab.selectedPaths.has(i.relativePath));
    if (!items.length) return;
    if (!window.confirm(`Permanently delete ${items.length} selected item(s)? This cannot be undone.`)) return;
    opManager.enqueue({
      type: 'delete',
      sourceLabel: tab.currentPath || tab.rootId,
      destLabel: 'Permanent Delete',
      adapter,
      tasks: items.map((item) => ({
        srcRootId: tab.rootId,
        srcPath: item.relativePath,
        size: item.size || 0,
        isDirectory: item.isDirectory,
      })),
    });
    showOpDrawer = true;
    renderOpDrawer();
    setTimeout(() => loadTabDirectory(tab, tab.currentPath, false), 300);
  };

  document.getElementById('btnExportList').onclick = () => {
    const tab = getActiveTab();
    const rows = normalizeFilesForExport(getVisibleItems(tab));
    const fmt = window.prompt('Export format (csv, json, txt, html):', 'csv');
    if (!fmt) return;
    if (fmt === 'csv') triggerDownload('files.csv', exportRowsToCsv(rows), 'text/csv');
    else if (fmt === 'json') triggerDownload('files.json', exportToJson(rows), 'application/json');
    else if (fmt === 'txt') triggerDownload('files.txt', exportRowsToTxt('File List', rows), 'text/plain');
    else if (fmt === 'html') triggerDownload('files.html', exportToStandaloneHtml('File List', rows), 'text/html');
  };

  document.getElementById('themeSelect').value = store.state.preferences.theme || 'dark';
  document.getElementById('themeSelect').onchange = (e) => {
    store.setPreference('theme', e.target.value);
    applyThemeAndDensity();
  };

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      document.getElementById('globalSearchInput').focus();
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'h') {
      e.preventDefault();
      store.setPreference('showHidden', !store.state.preferences.showHidden);
      renderWorkspace();
    }
  });
}

(async function boot() {
  window.__CS_BOOTED = true;
  await detectAndInitAdapter();
  tabs = [createTab({ rootId: roots[0]?.rootId || null })];
  activeTabId = tabs[0].id;
  wireEvents();
  await loadTabDirectory(tabs[0], '', false);
})();
