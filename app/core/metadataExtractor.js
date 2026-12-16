/**
 * Real Binary Metadata & Media Classification Extractor.
 * Parses file headers (JPEG/EXIF, PNG, GIF, WebP, BMP, MP4/MOV, WAV, MP3)
 * without loading entire large files into memory and without fabricating unavailable fields.
 */

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'heic', 'heif', 'dng', 'raw', 'arw', 'cr2', 'nef', 'svg', 'tiff', 'tif']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'mts', 'lrf', 'insv', '3gp']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg', 'opus', 'wma']);
const DOC_EXTS = new Set(['pdf', 'txt', 'md', 'markdown', 'json', 'xml', 'csv', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'py', 'java', 'kt', 'c', 'cpp', 'h', 'sh', 'yaml', 'yml', 'log', 'srt', 'vtt']);
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'rar', '7z']);
const PROJECT_EXTS = new Set(['prproj', 'drp', 'fcpxml', 'aep', 'kdenlive', 'veg', 'psd', 'xcf']);
const SIDECAR_EXTS = new Set(['lrf', 'srt', 'thm', 'xmp', 'aae']);

const MIME_MAP = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', heic: 'image/heic', dng: 'image/x-adobe-dng',
  mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm', lrf: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json',
  xml: 'application/xml', csv: 'text/csv', html: 'text/html', htm: 'text/html', srt: 'text/plain',
  zip: 'application/zip',
};

export function getExtension(filename) {
  if (!filename || typeof filename !== 'string') return '';
  const base = filename.split('/').pop();
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx + 1).toLowerCase();
}

export function classifyFile(filename, isDirectory = false) {
  if (isDirectory) return { category: 'folder', mimeType: 'inode/directory', extension: '' };
  const ext = getExtension(filename);
  const mimeType = MIME_MAP[ext] || 'application/octet-stream';
  let category = 'other';
  if (IMAGE_EXTS.has(ext)) category = 'image';
  else if (VIDEO_EXTS.has(ext)) category = 'video';
  else if (AUDIO_EXTS.has(ext)) category = 'audio';
  else if (DOC_EXTS.has(ext)) category = 'document';
  else if (ARCHIVE_EXTS.has(ext)) category = 'archive';
  else if (PROJECT_EXTS.has(ext)) category = 'project';
  return { category, mimeType, extension: ext };
}

export function classifyOrientation(width, height) {
  if (!width || !height) return null;
  if (width > height) return 'landscape';
  if (height > width) return 'portrait';
  return 'square';
}

export function computeAspectRatio(width, height) {
  if (!width || !height) return null;
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(Math.round(width), Math.round(height));
  return `${Math.round(width / d)}:${Math.round(height / d)}`;
}

/**
 * Detect camera source & sidecar stem (e.g. DJI Osmo Action, GoPro, Smartphone).
 */
export function detectCameraPattern(filename) {
  if (!filename) return null;
  const upper = filename.toUpperCase();
  if (/^DJI_\d{8}_?\d*/.test(upper) || /^DJI_\d{4}/.test(upper)) {
    return { cameraSource: 'DJI Camera', stem: filename.replace(/\.[^.]+$/, '') };
  }
  if (/^(GX|GH|GOPR)\d+/.test(upper)) {
    return { cameraSource: 'GoPro', stem: filename.replace(/\.[^.]+$/, '') };
  }
  if (/^(PXL|IMG|VID|MVIMG)_\d{8}/.test(upper)) {
    return { cameraSource: 'Smartphone', stem: filename.replace(/\.[^.]+$/, '') };
  }
  return null;
}

export function isSidecarExtension(ext) {
  return SIDECAR_EXTS.has((ext || '').toLowerCase());
}

/**
 * Group related camera media + sidecars (e.g. DJI_001.MP4, DJI_001.LRF, DJI_001.SRT, DJI_001.THM).
 */
export function findRelatedSidecars(files) {
  const byStem = new Map();
  for (const f of files) {
    if (f.isDirectory) continue;
    const dir = f.parentPath || '';
    const stem = (f.name || '').replace(/\.[^.]+$/, '');
    const key = `${dir}::${stem}`;
    if (!byStem.has(key)) byStem.set(key, []);
    byStem.get(key).push(f);
  }
  return byStem;
}

function readAscii(view, offset, length) {
  let out = '';
  const end = Math.min(view.byteLength, offset + length);
  for (let i = offset; i < end; i++) {
    const code = view.getUint8(i);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out.trim();
}

function parseExifDate(str) {
  // Format: "YYYY:MM:DD HH:MM:SS"
  const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/.exec(str || '');
  if (!m) return null;
  const ts = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6])
  ).getTime();
  return Number.isNaN(ts) ? null : ts;
}

function parseTiffExif(view, tiffStart) {
  const result = {};
  if (tiffStart + 8 > view.byteLength) return result;
  const endian = view.getUint16(tiffStart, false);
  const le = endian === 0x4949; // 'II'
  if (!le && endian !== 0x4D4D) return result;

  const magic = view.getUint16(tiffStart + 2, le);
  if (magic !== 42) return result;

  const ifd0Offset = tiffStart + view.getUint32(tiffStart + 4, le);

  const readIfd = (offset, handler) => {
    if (offset + 2 > view.byteLength) return;
    const count = view.getUint16(offset, le);
    for (let i = 0; i < count; i++) {
      const entryOffset = offset + 2 + i * 12;
      if (entryOffset + 12 > view.byteLength) break;
      const tag = view.getUint16(entryOffset, le);
      const type = view.getUint16(entryOffset + 2, le);
      const numValues = view.getUint32(entryOffset + 4, le);
      const valueOffsetField = entryOffset + 8;
      handler(tag, type, numValues, valueOffsetField);
    }
  };

  const readStringTag = (type, numValues, valueOffsetField) => {
    if (type !== 2 || numValues === 0) return null;
    if (numValues <= 4) {
      return readAscii(view, valueOffsetField, numValues);
    }
    const strOffset = tiffStart + view.getUint32(valueOffsetField, le);
    return readAscii(view, strOffset, numValues);
  };

  const readShortOrLong = (type, valueOffsetField) => {
    if (type === 3) return view.getUint16(valueOffsetField, le);
    if (type === 4) return view.getUint32(valueOffsetField, le);
    return null;
  };

  let exifIfdOffset = null;
  let gpsIfdOffset = null;

  readIfd(ifd0Offset, (tag, type, count, valField) => {
    if (tag === 0x010F) result.cameraMake = readStringTag(type, count, valField) || null;
    else if (tag === 0x0110) result.cameraModel = readStringTag(type, count, valField) || null;
    else if (tag === 0x0112) result.exifOrientation = readShortOrLong(type, valField);
    else if (tag === 0x0132 && !result.capturedAt) {
      const dt = readStringTag(type, count, valField);
      result.capturedAt = parseExifDate(dt);
    } else if (tag === 0x8769) {
      exifIfdOffset = tiffStart + view.getUint32(valField, le);
    } else if (tag === 0x8825) {
      gpsIfdOffset = tiffStart + view.getUint32(valField, le);
    }
  });

  if (exifIfdOffset) {
    readIfd(exifIfdOffset, (tag, type, count, valField) => {
      if (tag === 0x9003 || tag === 0x9004) {
        const dt = readStringTag(type, count, valField);
        const parsed = parseExifDate(dt);
        if (parsed) result.capturedAt = parsed;
      } else if (tag === 0xA002) {
        result.width = result.width || readShortOrLong(type, valField);
      } else if (tag === 0xA003) {
        result.height = result.height || readShortOrLong(type, valField);
      }
    });
  }

  if (gpsIfdOffset) {
    const gps = {};
    const readRational3 = (valField) => {
      const off = tiffStart + view.getUint32(valField, le);
      if (off + 24 > view.byteLength) return null;
      const d = view.getUint32(off, le) / (view.getUint32(off + 4, le) || 1);
      const m = view.getUint32(off + 8, le) / (view.getUint32(off + 12, le) || 1);
      const s = view.getUint32(off + 16, le) / (view.getUint32(off + 20, le) || 1);
      return d + m / 60 + s / 3600;
    };
    readIfd(gpsIfdOffset, (tag, type, count, valField) => {
      if (tag === 1) gps.latRef = readStringTag(type, count, valField);
      else if (tag === 2) gps.lat = readRational3(valField);
      else if (tag === 3) gps.lonRef = readStringTag(type, count, valField);
      else if (tag === 4) gps.lon = readRational3(valField);
    });
    if (gps.lat != null && gps.lon != null) {
      const lat = gps.latRef === 'S' ? -gps.lat : gps.lat;
      const lon = gps.lonRef === 'W' ? -gps.lon : gps.lon;
      result.gps = { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };
    }
  }

  return result;
}

export function parseJpegMetadata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 4 || view.getUint16(0, false) !== 0xFFD8) return {};
  const meta = {};
  let offset = 2;

  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset, false);
    offset += 2;
    if (marker === 0xFFDA || marker === 0xFFD9) break;
    if ((marker & 0xFF00) !== 0xFF00) break;
    const len = view.getUint16(offset, false);
    if (len < 2) break;

    if (marker === 0xFFE1 && offset + 8 <= view.byteLength) {
      // APP1 Exif
      const hdr = readAscii(view, offset + 2, 6);
      if (hdr === 'Exif') {
        Object.assign(meta, parseTiffExif(view, offset + 8));
      }
    } else if (marker >= 0xFFC0 && marker <= 0xFFC3 && offset + 7 <= view.byteLength) {
      // SOF0..SOF3
      meta.height = view.getUint16(offset + 3, false);
      meta.width = view.getUint16(offset + 5, false);
    }

    offset += len;
  }

  if (meta.width && meta.height) {
    meta.orientation = classifyOrientation(meta.width, meta.height);
    meta.aspectRatio = computeAspectRatio(meta.width, meta.height);
  }
  return meta;
}

export function parsePngMetadata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 24) return {};
  if (view.getUint32(0, false) !== 0x89504E47) return {};
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return {
    width,
    height,
    orientation: classifyOrientation(width, height),
    aspectRatio: computeAspectRatio(width, height),
  };
}

export function parseGifMetadata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 10) return {};
  const sig = readAscii(view, 0, 3);
  if (sig !== 'GIF') return {};
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return {
    width,
    height,
    orientation: classifyOrientation(width, height),
    aspectRatio: computeAspectRatio(width, height),
  };
}

export function parseBmpMetadata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 26) return {};
  if (view.getUint8(0) !== 0x42 || view.getUint8(1) !== 0x4D) return {};
  const width = Math.abs(view.getInt32(18, true));
  const height = Math.abs(view.getInt32(22, true));
  return {
    width,
    height,
    orientation: classifyOrientation(width, height),
    aspectRatio: computeAspectRatio(width, height),
  };
}

export function parseWebpMetadata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 30) return {};
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WEBP') return {};
  const chunk = readAscii(view, 12, 4);
  let width = null;
  let height = null;
  if (chunk === 'VP8X') {
    width = 1 + (view.getUint8(24) | (view.getUint8(25) << 8) | (view.getUint8(26) << 16));
    height = 1 + (view.getUint8(27) | (view.getUint8(28) << 8) | (view.getUint8(29) << 16));
  } else if (chunk === 'VP8 ' && view.byteLength >= 30) {
    width = view.getUint16(26, true) & 0x3FFF;
    height = view.getUint16(28, true) & 0x3FFF;
  } else if (chunk === 'VP8L' && view.byteLength >= 25) {
    const bits = view.getUint32(21, true);
    width = (bits & 0x3FFF) + 1;
    height = ((bits >> 14) & 0x3FFF) + 1;
  }
  if (!width || !height) return {};
  return {
    width,
    height,
    orientation: classifyOrientation(width, height),
    aspectRatio: computeAspectRatio(width, height),
  };
}

export function parseMp4Metadata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const meta = {};
  const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta']);
  const MAC_EPOCH_OFFSET = 2082844800; // seconds between 1904-01-01 and 1970-01-01

  const walk = (start, end) => {
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos, false);
      const type = String.fromCharCode(
        view.getUint8(pos + 4), view.getUint8(pos + 5),
        view.getUint8(pos + 6), view.getUint8(pos + 7)
      );
      let headerSize = 8;
      if (size === 1 && pos + 16 <= end) {
        size = Number(view.getBigUint64(pos + 8, false));
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;

      const payloadStart = pos + headerSize;
      const payloadEnd = pos + size;

      if (type === 'mvhd' && payloadStart + 20 <= payloadEnd) {
        const version = view.getUint8(payloadStart);
        if (version === 0 && payloadStart + 20 <= payloadEnd) {
          const creation = view.getUint32(payloadStart + 4, false);
          const timescale = view.getUint32(payloadStart + 12, false);
          const duration = view.getUint32(payloadStart + 16, false);
          if (timescale > 0) meta.duration = Number((duration / timescale).toFixed(2));
          if (creation > MAC_EPOCH_OFFSET) meta.capturedAt = (creation - MAC_EPOCH_OFFSET) * 1000;
        } else if (version === 1 && payloadStart + 32 <= payloadEnd) {
          const creation = Number(view.getBigUint64(payloadStart + 4, false));
          const timescale = view.getUint32(payloadStart + 20, false);
          const duration = Number(view.getBigUint64(payloadStart + 24, false));
          if (timescale > 0) meta.duration = Number((duration / timescale).toFixed(2));
          if (creation > MAC_EPOCH_OFFSET) meta.capturedAt = (creation - MAC_EPOCH_OFFSET) * 1000;
        }
      } else if (type === 'tkhd' && payloadStart + 84 <= payloadEnd) {
        const version = view.getUint8(payloadStart);
        const dimOffset = version === 1 ? payloadStart + 88 : payloadStart + 76;
        if (dimOffset + 8 <= payloadEnd) {
          const w = view.getUint32(dimOffset, false) >>> 16;
          const h = view.getUint32(dimOffset + 4, false) >>> 16;
          if (w > 0 && h > 0) {
            meta.width = w;
            meta.height = h;
            meta.orientation = classifyOrientation(w, h);
            meta.aspectRatio = computeAspectRatio(w, h);
          }
        }
      } else if (type === 'stsd' && payloadStart + 16 <= payloadEnd) {
        const codec = String.fromCharCode(
          view.getUint8(payloadStart + 12), view.getUint8(payloadStart + 13),
          view.getUint8(payloadStart + 14), view.getUint8(payloadStart + 15)
        );
        if (/^[a-zA-Z0-9]{4}$/.test(codec) && !meta.codec) {
          meta.codec = codec;
        }
      } else if (CONTAINER_BOXES.has(type)) {
        walk(payloadStart, payloadEnd);
      }

      pos = payloadEnd;
    }
  };

  walk(0, view.byteLength);
  return meta;
}

export function parseWavMetadata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 44) return {};
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') return {};
  let pos = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let channels = 0;
  let dataSize = 0;

  while (pos + 8 <= view.byteLength) {
    const id = String.fromCharCode(
      view.getUint8(pos), view.getUint8(pos + 1),
      view.getUint8(pos + 2), view.getUint8(pos + 3)
    );
    const size = view.getUint32(pos + 4, true);
    if (id === 'fmt ' && pos + 24 <= view.byteLength) {
      channels = view.getUint16(pos + 10, true);
      sampleRate = view.getUint32(pos + 12, true);
      byteRate = view.getUint32(pos + 16, true);
    } else if (id === 'data') {
      dataSize = size;
    }
    pos += 8 + size + (size % 2);
  }

  const meta = { codec: 'PCM/WAV' };
  if (sampleRate) meta.sampleRate = sampleRate;
  if (channels) meta.channels = channels;
  if (byteRate) meta.bitrate = byteRate * 8;
  if (byteRate > 0 && dataSize > 0) {
    meta.duration = Number((dataSize / byteRate).toFixed(2));
  }
  return meta;
}

/**
 * Extract real metadata from a file's header bytes.
 * Never fabricates unavailable metadata.
 */
export function extractMetadataFromBytes(filename, bytes, fileSize = null) {
  const { extension } = classifyFile(filename);
  const camPattern = detectCameraPattern(filename);
  let meta = {};

  if (bytes && bytes.byteLength > 0) {
    if (extension === 'jpg' || extension === 'jpeg') meta = parseJpegMetadata(bytes);
    else if (extension === 'png') meta = parsePngMetadata(bytes);
    else if (extension === 'gif') meta = parseGifMetadata(bytes);
    else if (extension === 'bmp') meta = parseBmpMetadata(bytes);
    else if (extension === 'webp') meta = parseWebpMetadata(bytes);
    else if (extension === 'mp4' || extension === 'mov' || extension === 'm4v' || extension === 'lrf') meta = parseMp4Metadata(bytes);
    else if (extension === 'wav') meta = parseWavMetadata(bytes);
  }

  if (camPattern && !meta.cameraSource) {
    meta.cameraSource = camPattern.cameraSource;
  }
  if (meta.duration && fileSize && !meta.bitrate) {
    meta.bitrate = Math.round((fileSize * 8) / meta.duration);
  }
  return meta;
}
