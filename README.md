# Universal File & Creator Studio

A portable, offline-first, cross-platform File Management and Content Creator Studio built with zero external runtime dependencies.

---

## Distribution & Launch Modes

### Mode A — Standalone HTML (`index.html` / `dist/CreatorStudio-standalone.html`)
- Open `dist/CreatorStudio-standalone.html` directly in Chromium/Chrome/Edge on desktop or Android, or serve the `CreatorStudio/` folder locally.
- Uses the browser **File System Access API** (`showDirectoryPicker`) for read/write/stream/create/copy/delete where supported, and automatically falls back to `<input type="file" webkitdirectory>` (read-only) when unavailable.
- Never simulates writes when the browser restricts filesystem access.

### Mode B — Native Android APK (`dist/CreatorStudio-debug.apk`)
- Built specifically for the **Android + USB-C/OTG SSD** workflow where mobile browsers restrict `showDirectoryPicker`.
- Uses Android **Storage Access Framework (SAF)** (`ACTION_OPEN_DOCUMENT_TREE`), `DocumentsContract`, `ContentResolver`, and `takePersistableUriPermission` to grant persistent read/write/streaming access to external USB-C SSDs, SD cards, and internal storage—completely offline.
- **How to use on Android with an external SSD:**
  1. Install `dist/CreatorStudio-debug.apk` on your Android phone (e.g. Samsung Galaxy S24 FE).
  2. Connect your USB-C SSD via USB-C/OTG.
  3. Open **Creator Studio**, tap **+** next to *Storage Devices*, and select your external SSD root in the Android system picker.
  4. Grant access; the SSD remains accessible across app restarts with streaming copy/move, recursive search, filtering, previews, ingestion, and verified backups.

### Mode C — Desktop Local Server (`platform/desktop/server.mjs`)
- Zero-dependency Node.js (>=20) local server with HTTP `Range` streaming for 4K/multi-GB videos, atomic temp-file writes, streaming SHA-256 checksums, and native OS reveal.
- Launchers in `launchers/`:
  - macOS: double-click `launchers/start-desktop.command`
  - Linux/macOS CLI: `./launchers/start-desktop.sh`
  - Windows: double-click `launchers/start-desktop.bat`

### Mode D — Optional Remote LAN Access (Disabled by Default)
- Start with `node platform/desktop/server.mjs --remote` to bind to LAN with a randomly generated pairing token (`X-Creator-Token`).

---

## Platform Capability Matrix

| Capability | Mode A (FSA Browser) | Mode A (Fallback) | Mode B (Android APK) | Mode C (Desktop Server) |
|---|---|---|---|---|
| Offline Operation | Yes | Yes | Yes | Yes |
| External USB-C SSD | Desktop Chromium | Read-Only | Yes (SAF OTG) | Yes |
| Recursive Search & Filters | Yes | Yes | Yes | Yes |
| Copy / Move / Create / Delete | Yes | No (Read-Only) | Yes (Streaming) | Yes (Streaming) |
| Persisted Permissions | Session | Session | Yes | Yes |
| Range Video Scrubbing | Blob/Stream | Blob | Content URI | HTTP 206 Range |
| Reveal in Native Manager | No | No | No | Yes |

---

## Automated Tests

Run all unit, integration, security, desktop server, standalone bundle, and APK verification tests:

```bash
cd CreatorStudio
npm test
```

Rebuild the standalone HTML or Android APK:

```bash
npm run build:standalone
./platform/android/build-apk.sh
```
