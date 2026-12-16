/**
 * Unified Filesystem Adapter Interface & Runtime Capability Detection.
 */

export function createCapabilities(overrides = {}) {
  return {
    mode: 'unknown', // 'browser_fs_access' | 'browser_webkitdirectory' | 'desktop_server' | 'android_saf' | 'memory_test'
    canPickDirectory: false,
    canRead: false,
    canWrite: false,
    canDelete: false,
    canMove: false,
    canRename: false,
    canCreateFolder: false,
    canStream: false,
    canComputeHash: false,
    canGetStorageInfo: false,
    canRevealInOS: false,
    supportsPersistentPermissions: false,
    supportsBackgroundTransfers: false,
    ...overrides,
  };
}

export function detectRuntimeMode() {
  if (typeof window !== 'undefined') {
    if (window.CreatorStudioNative) {
      return 'android_saf';
    }
    if (window.location && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
      // Check if served by Desktop server (app will probe /api/health)
      return 'web_or_desktop';
    }
    if (typeof window.showDirectoryPicker === 'function') {
      return 'browser_fs_access';
    }
    return 'browser_fallback';
  }
  return 'node';
}
