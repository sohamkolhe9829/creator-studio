/**
 * Portable Settings & Creator Metadata Store.
 * Persists preferences, themes, filter presets, project templates,
 * creator tags/ratings/notes, bookmarks, and session state to localStorage + IndexedDB,
 * with full JSON export/import for portability across devices.
 */

const STORAGE_KEY = 'creator_studio_state_v1';

export function createDefaultState() {
  return {
    version: 1,
    preferences: {
      theme: 'dark', // 'dark' | 'light' | 'amoled' | 'system'
      density: 'comfortable', // 'compact' | 'comfortable' | 'spacious'
      showHidden: false,
      folderPosition: 'first',
      concurrency: 2,
      timezone: '',
    },
    bookmarks: [], // [{ rootId, path, label }]
    recentLocations: [], // [{ rootId, path, label, visitedAt }]
    filterPresets: [], // [{ id, name, filter }]
    projectTemplates: [], // custom templates
    customCategories: [],
    creatorMetadata: {}, // key: `${rootId}::${relativePath}` -> { tags, rating, colourLabel, notes, workflowCategory, reviewStatus, favourite }
    operationHistory: [],
    backupManifests: [],
    session: {
      tabs: [],
      activeTabId: null,
    },
  };
}

export class SettingsStore {
  constructor() {
    this.state = createDefaultState();
    this._listeners = new Set();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    for (const fn of this._listeners) fn(this.state);
  }

  load() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          this.state = {
            ...createDefaultState(),
            ...parsed,
            preferences: { ...createDefaultState().preferences, ...(parsed.preferences || {}) },
          };
        }
      }
    } catch {
      // keep defaults if storage is unavailable or corrupted
    }
    return this.state;
  }

  save() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      }
    } catch {
      // ignore quota errors
    }
    this._emit();
  }

  setPreference(key, value) {
    this.state.preferences[key] = value;
    this.save();
  }

  getCreatorMeta(rootId, relativePath) {
    return this.state.creatorMetadata[`${rootId}::${relativePath}`] || null;
  }

  setCreatorMeta(rootId, relativePath, patch) {
    const key = `${rootId}::${relativePath}`;
    const existing = this.state.creatorMetadata[key] || {
      tags: [],
      rating: 0,
      colourLabel: 'none',
      notes: '',
      workflowCategory: '',
      reviewStatus: 'unreviewed', // 'unreviewed' | 'shortlisted' | 'rejected' | 'reviewed'
      favourite: false,
    };
    this.state.creatorMetadata[key] = { ...existing, ...patch };
    this.save();
    return this.state.creatorMetadata[key];
  }

  addBookmark(rootId, path, label) {
    const exists = this.state.bookmarks.some((b) => b.rootId === rootId && b.path === path);
    if (!exists) {
      this.state.bookmarks.push({ rootId, path, label: label || path || 'Root' });
      this.save();
    }
  }

  removeBookmark(rootId, path) {
    this.state.bookmarks = this.state.bookmarks.filter((b) => !(b.rootId === rootId && b.path === path));
    this.save();
  }

  recordRecent(rootId, path, label) {
    this.state.recentLocations = [
      { rootId, path, label: label || path || 'Root', visitedAt: Date.now() },
      ...this.state.recentLocations.filter((r) => !(r.rootId === rootId && r.path === path)),
    ].slice(0, 20);
    this.save();
  }

  exportAll() {
    return JSON.stringify(this.state, null, 2);
  }

  importAll(jsonString) {
    const parsed = JSON.parse(jsonString);
    if (!parsed || typeof parsed !== 'object' || !parsed.preferences) {
      throw new Error('Invalid Creator Studio backup JSON');
    }
    this.state = {
      ...createDefaultState(),
      ...parsed,
      preferences: { ...createDefaultState().preferences, ...parsed.preferences },
    };
    this.save();
    return this.state;
  }
}
