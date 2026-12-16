package com.creatorstudio.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.database.Cursor;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.StatFs;
import android.provider.DocumentsContract;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Native Android Storage Access Framework (SAF) Bridge.
 * Supports external USB-C/OTG SSDs, SD cards, and internal storage
 * with persisted URI permissions and streaming I/O.
 */
public class SafBridge {
    public static final int REQ_OPEN_TREE = 9001;
    private static final String PREFS = "creator_studio_saf_roots";
    private static final int BUFFER_SIZE = 256 * 1024;

    private final Activity activity;
    private final WebView webView;
    private final ContentResolver resolver;
    private final Map<String, Uri> roots = new HashMap<>();

    public SafBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
        this.resolver = activity.getContentResolver();
        loadPersistedRoots();
    }

    private void loadPersistedRoots() {
        List<UriPermission> perms = resolver.getPersistedUriPermissions();
        SharedPreferences prefs = activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE);
        for (UriPermission p : perms) {
            if (p.isReadPermission()) {
                Uri uri = p.getUri();
                String id = "saf_" + Math.abs(uri.toString().hashCode());
                roots.put(id, uri);
                if (!prefs.contains(id)) {
                    prefs.edit().putString(id, uri.toString()).apply();
                }
            }
        }
    }

    @JavascriptInterface
    public void pickDirectory() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION |
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION |
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION |
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        );
        activity.startActivityForResult(intent, REQ_OPEN_TREE);
    }

    public void handleTreePicked(Intent data) {
        if (data == null || data.getData() == null) {
            notifyJs("window.__onAndroidRootPicked(" + JSONObject.quote("{\"error\":\"Selection cancelled\"}") + ")");
            return;
        }
        Uri treeUri = data.getData();
        int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        try {
            resolver.takePersistableUriPermission(treeUri, flags);
        } catch (Exception ignored) {}

        String id = "saf_" + Math.abs(treeUri.toString().hashCode());
        roots.put(id, treeUri);
        activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE).edit().putString(id, treeUri.toString()).apply();

        try {
            JSONObject obj = new JSONObject();
            obj.put("rootId", id);
            obj.put("label", getTreeDisplayName(treeUri));
            obj.put("readOnly", false);
            notifyJs("window.__onAndroidRootPicked(" + JSONObject.quote(obj.toString()) + ")");
        } catch (Exception e) {
            notifyJs("window.__onAndroidRootPicked(" + JSONObject.quote("{\"error\":\"" + e.getMessage() + "\"}") + ")");
        }
    }

    private void notifyJs(final String script) {
        webView.post(() -> webView.evaluateJavascript(script, null));
    }

    private String getTreeDisplayName(Uri treeUri) {
        String docId = DocumentsContract.getTreeDocumentId(treeUri);
        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
        try (Cursor c = resolver.query(docUri, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) {}
        return docId;
    }

    @JavascriptInterface
    public String getRoots() {
        try {
            JSONArray arr = new JSONArray();
            for (Map.Entry<String, Uri> entry : roots.entrySet()) {
                JSONObject o = new JSONObject();
                o.put("rootId", entry.getKey());
                o.put("label", getTreeDisplayName(entry.getValue()));
                o.put("readOnly", false);
                o.put("connected", true);
                arr.put(o);
            }
            return arr.toString();
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    @JavascriptInterface
    public String getStorageInfo(String rootId) {
        try {
            // Query internal/app storage stats as baseline; external OTG capacity may be unavailable via SAF
            StatFs stat = new StatFs(activity.getFilesDir().getAbsolutePath());
            JSONObject o = new JSONObject();
            o.put("totalBytes", JSONObject.NULL);
            o.put("usedBytes", JSONObject.NULL);
            o.put("availableBytes", JSONObject.NULL);
            o.put("appInternalFreeBytes", stat.getAvailableBytes());
            return o.toString();
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    private Uri resolveDocumentUri(Uri treeUri, String relPath) {
        String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
        Uri currentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId);
        if (relPath == null || relPath.isEmpty()) return currentUri;

        String[] parts = relPath.split("/");
        for (String part : parts) {
            if (part.isEmpty()) continue;
            Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(
                treeUri, DocumentsContract.getDocumentId(currentUri)
            );
            String foundId = null;
            try (Cursor c = resolver.query(childrenUri, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME
            }, null, null, null)) {
                if (c != null) {
                    while (c.moveToNext()) {
                        if (part.equals(c.getString(1))) {
                            foundId = c.getString(0);
                            break;
                        }
                    }
                }
            }
            if (foundId == null) return null;
            currentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, foundId);
        }
        return currentUri;
    }

    @JavascriptInterface
    public String listDirectory(String rootId, String dirPath) {
        try {
            Uri treeUri = roots.get(rootId);
            if (treeUri == null) return errorJson("Unauthorized root: " + rootId);
            Uri dirUri = resolveDocumentUri(treeUri, dirPath);
            if (dirUri == null) return errorJson("Directory not found: " + dirPath);

            Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(
                treeUri, DocumentsContract.getDocumentId(dirUri)
            );
            JSONArray arr = new JSONArray();
            try (Cursor c = resolver.query(childrenUri, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                DocumentsContract.Document.COLUMN_FLAGS
            }, null, null, null)) {
                if (c != null) {
                    while (c.moveToNext()) {
                        String docId = c.getString(0);
                        String name = c.getString(1);
                        String mime = c.getString(2);
                        long size = c.isNull(3) ? 0 : c.getLong(3);
                        long mtime = c.isNull(4) ? 0 : c.getLong(4);
                        int flags = c.isNull(5) ? 0 : c.getInt(5);
                        boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                        String rel = (dirPath == null || dirPath.isEmpty()) ? name : dirPath + "/" + name;

                        JSONObject item = new JSONObject();
                        item.put("name", name);
                        item.put("relativePath", rel);
                        item.put("isDirectory", isDir);
                        item.put("mimeType", mime);
                        item.put("size", size);
                        item.put("modifiedAt", mtime > 0 ? mtime : JSONObject.NULL);
                        item.put("canWrite", (flags & DocumentsContract.Document.FLAG_SUPPORTS_WRITE) != 0);
                        item.put("contentUri", DocumentsContract.buildDocumentUriUsingTree(treeUri, docId).toString());
                        arr.put(item);
                    }
                }
            }
            return arr.toString();
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    @JavascriptInterface
    public String exists(String rootId, String relPath) {
        Uri treeUri = roots.get(rootId);
        if (treeUri == null) return "false";
        return resolveDocumentUri(treeUri, relPath) != null ? "true" : "false";
    }

    @JavascriptInterface
    public String createDirectory(String rootId, String relPath) {
        try {
            Uri treeUri = roots.get(rootId);
            if (treeUri == null) return errorJson("Unauthorized root");
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri cur = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId);
            for (String part : relPath.split("/")) {
                if (part.isEmpty()) continue;
                Uri next = resolveChild(treeUri, cur, part);
                if (next == null) {
                    next = DocumentsContract.createDocument(resolver, cur, DocumentsContract.Document.MIME_TYPE_DIR, part);
                }
                cur = next;
            }
            return "{\"ok\":true}";
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    private Uri resolveChild(Uri treeUri, Uri parentUri, String name) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(
            treeUri, DocumentsContract.getDocumentId(parentUri)
        );
        try (Cursor c = resolver.query(childrenUri, new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME
        }, null, null, null)) {
            if (c != null) {
                while (c.moveToNext()) {
                    if (name.equals(c.getString(1))) {
                        return DocumentsContract.buildDocumentUriUsingTree(treeUri, c.getString(0));
                    }
                }
            }
        }
        return null;
    }

    @JavascriptInterface
    public String copyFile(String srcRootId, String srcPath, String dstRootId, String dstPath) {
        try {
            Uri srcTree = roots.get(srcRootId);
            Uri dstTree = roots.get(dstRootId);
            Uri srcUri = resolveDocumentUri(srcTree, srcPath);
            if (srcUri == null) return errorJson("Source file not found");

            int slash = dstPath.lastIndexOf('/');
            String parentRel = slash > 0 ? dstPath.substring(0, slash) : "";
            String fileName = slash >= 0 ? dstPath.substring(slash + 1) : dstPath;
            createDirectory(dstRootId, parentRel);
            Uri parentUri = resolveDocumentUri(dstTree, parentRel);
            Uri dstUri = DocumentsContract.createDocument(resolver, parentUri, "application/octet-stream", fileName);

            try (InputStream in = resolver.openInputStream(srcUri);
                 OutputStream out = resolver.openOutputStream(dstUri)) {
                byte[] buf = new byte[BUFFER_SIZE];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                }
            }
            return "{\"ok\":true}";
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    @JavascriptInterface
    public String moveFile(String srcRootId, String srcPath, String dstRootId, String dstPath) {
        String cp = copyFile(srcRootId, srcPath, dstRootId, dstPath);
        if (cp.contains("\"error\"")) return cp;
        return deleteEntry(srcRootId, srcPath, false);
    }

    @JavascriptInterface
    public String deleteEntry(String rootId, String relPath, boolean recursive) {
        try {
            Uri treeUri = roots.get(rootId);
            Uri target = resolveDocumentUri(treeUri, relPath);
            if (target == null) return errorJson("Entry not found");
            DocumentsContract.deleteDocument(resolver, target);
            return "{\"ok\":true}";
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    @JavascriptInterface
    public String rename(String rootId, String relPath, String newName) {
        try {
            Uri treeUri = roots.get(rootId);
            Uri target = resolveDocumentUri(treeUri, relPath);
            if (target == null) return errorJson("Entry not found");
            DocumentsContract.renameDocument(resolver, target, newName);
            return "{\"ok\":true}";
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    @JavascriptInterface
    public String readTextSlice(String rootId, String relPath, int start, int length) {
        try {
            Uri treeUri = roots.get(rootId);
            Uri target = resolveDocumentUri(treeUri, relPath);
            if (target == null) return errorJson("File not found");
            try (InputStream in = resolver.openInputStream(target)) {
                long skipped = 0;
                while (skipped < start) {
                    long s = in.skip(start - skipped);
                    if (s <= 0) break;
                    skipped += s;
                }
                byte[] buf = new byte[Math.min(length, 262144)];
                int read = in.read(buf);
                JSONObject o = new JSONObject();
                o.put("text", read > 0 ? new String(buf, 0, read, StandardCharsets.UTF_8) : "");
                return o.toString();
            }
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    @JavascriptInterface
    public String computeHash(String rootId, String relPath, String mode) {
        try {
            Uri treeUri = roots.get(rootId);
            Uri target = resolveDocumentUri(treeUri, relPath);
            if (target == null) return errorJson("File not found");
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            try (InputStream in = resolver.openInputStream(target)) {
                byte[] buf = new byte[BUFFER_SIZE];
                int n;
                while ((n = in.read(buf)) > 0) {
                    md.update(buf, 0, n);
                    if ("partial".equals(mode)) break;
                }
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : md.digest()) hex.append(String.format("%02x", b));
            JSONObject o = new JSONObject();
            o.put("sha256", hex.toString());
            return o.toString();
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    @JavascriptInterface
    public String getContentUri(String rootId, String relPath) {
        try {
            Uri treeUri = roots.get(rootId);
            Uri target = resolveDocumentUri(treeUri, relPath);
            JSONObject o = new JSONObject();
            o.put("uri", target != null ? target.toString() : JSONObject.NULL);
            return o.toString();
        } catch (Exception e) {
            return errorJson(e.getMessage());
        }
    }

    private String errorJson(String msg) {
        try {
            return new JSONObject().put("error", msg == null ? "Unknown error" : msg).toString();
        } catch (Exception e) {
            return "{\"error\":\"Unknown error\"}";
        }
    }
}
