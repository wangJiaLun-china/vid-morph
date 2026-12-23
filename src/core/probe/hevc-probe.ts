import type { MediaContainerFormat, ProbeResult } from '../../shared/types';

const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'mp71',
  'avc1',
  'hev1',
  'hvc1',
  'hevc',
  'M4V ',
  'M4A ',
  'qt  ',
  'dash',
  'msdh',
  'msix',
]);

const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
const HEVC_TAGS = new Set(['hvc1', 'hev1']);

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint64(bytes: Uint8Array, offset: number): number {
  const hi = readUint32(bytes, offset);
  const lo = readUint32(bytes, offset + 4);
  return hi * 0x100000000 + lo;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

interface BoxHeader {
  type: string;
  size: number;
  headerSize: number;
}

function parseBoxHeader(bytes: Uint8Array, offset: number, limit: number): BoxHeader | null {
  if (offset + 8 > limit) return null;
  const rawSize = readUint32(bytes, offset);
  const type = readFourCC(bytes, offset + 4);

  if (rawSize === 1) {
    if (offset + 16 > limit) return null;
    const largeSize = readUint64(bytes, offset + 8);
    if (largeSize < 16) return null;
    return { type, size: largeSize, headerSize: 16 };
  }
  if (rawSize === 0) {
    return { type, size: limit - offset, headerSize: 8 };
  }
  if (rawSize < 8) return null;
  return { type, size: rawSize, headerSize: 8 };
}

function isValidFtyp(bytes: Uint8Array, start: number, end: number): boolean {
  if (start + 8 > end) return false;
  const majorBrand = readFourCC(bytes, start);
  if (MP4_BRANDS.has(majorBrand)) return true;
  // Check compatible_brands starting at start + 8
  for (let p = start + 8; p + 4 <= end; p += 4) {
    const compat = readFourCC(bytes, p);
    if (MP4_BRANDS.has(compat)) return true;
  }
  return false;
}

function scanStsd(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
): { foundHevc: boolean; codecTag?: 'hvc1' | 'hev1' } {
  // FullBox: 4 bytes version+flags + 4 bytes entry_count
  if (payloadStart + 8 > payloadEnd) return { foundHevc: false };
  const entryCount = readUint32(bytes, payloadStart + 4);
  let cursor = payloadStart + 8;

  for (let i = 0; i < entryCount && cursor + 8 <= payloadEnd; i++) {
    const entry = parseBoxHeader(bytes, cursor, payloadEnd);
    if (!entry) break;
    const entryEnd = Math.min(cursor + entry.size, payloadEnd);

    if (HEVC_TAGS.has(entry.type)) {
      return { foundHevc: true, codecTag: entry.type as 'hvc1' | 'hev1' };
    }

    // VisualSampleEntry has 78 bytes before child boxes (8 byte header + 70 bytes fields)
    // Check inside if generic or transformed entry wraps hvcC
    const childStart = cursor + entry.headerSize + 70;
    if (childStart < entryEnd) {
      let childCursor = childStart;
      while (childCursor + 8 <= entryEnd) {
        const child = parseBoxHeader(bytes, childCursor, entryEnd);
        if (!child) break;
        if (child.type === 'hvcC') {
          return {
            foundHevc: true,
            codecTag: HEVC_TAGS.has(entry.type) ? (entry.type as 'hvc1' | 'hev1') : 'hvc1',
          };
        }
        childCursor += child.size;
      }
    }

    cursor += entry.size;
  }

  return { foundHevc: false };
}

function scanContainer(
  bytes: Uint8Array,
  start: number,
  end: number,
): { sawMoov: boolean; foundHevc: boolean; codecTag?: 'hvc1' | 'hev1' } {
  let sawMoov = false;
  let cursor = start;

  while (cursor + 8 <= end) {
    const box = parseBoxHeader(bytes, cursor, end);
    if (!box) break;
    const boxEnd = Math.min(cursor + box.size, end);
    const payloadStart = cursor + box.headerSize;

    if (box.type === 'moov') {
      sawMoov = true;
      const res = scanContainer(bytes, payloadStart, boxEnd);
      if (res.foundHevc) {
        return { sawMoov: true, foundHevc: true, codecTag: res.codecTag };
      }
    } else if (CONTAINER_BOXES.has(box.type)) {
      const res = scanContainer(bytes, payloadStart, boxEnd);
      if (res.foundHevc) {
        return { sawMoov: sawMoov || res.sawMoov, foundHevc: true, codecTag: res.codecTag };
      }
    } else if (box.type === 'stsd') {
      const res = scanStsd(bytes, payloadStart, boxEnd);
      if (res.foundHevc) {
        return { sawMoov, foundHevc: true, codecTag: res.codecTag };
      }
    }

    cursor += box.size;
  }

  return { sawMoov, foundHevc: false };
}

/**
 * Inspect an initial MP4/MOV buffer (typically the first 64KB) to detect H.265/HEVC.
 * Safely skips `mdat` payloads and reports `needsTailRange` when `moov` is past the buffer.
 */
export function probeMp4Buffer(bytes: Uint8Array, fileOffset = 0): ProbeResult {
  if (bytes.length < 12) {
    return { isMp4OrMov: false, isHevc: false, reason: 'Buffer too small' };
  }

  let cursor = 0;
  let isMp4OrMov = fileOffset !== 0;
  let sawMoov = false;
  let moovOffset: number | undefined;

  while (cursor + 8 <= bytes.length) {
    const box = parseBoxHeader(bytes, cursor, bytes.length);
    if (!box) break;

    if (cursor === 0 && fileOffset === 0) {
      if (box.type !== 'ftyp') {
        return { isMp4OrMov: false, isHevc: false, reason: 'Missing leading ftyp box' };
      }
      const ftypEnd = Math.min(cursor + box.size, bytes.length);
      if (!isValidFtyp(bytes, cursor + box.headerSize, ftypEnd)) {
        return { isMp4OrMov: false, isHevc: false, reason: 'Unrecognized ftyp brand' };
      }
      isMp4OrMov = true;
    }

    const boxNextOffset = fileOffset + cursor + box.size;

    if (box.type === 'moov') {
      sawMoov = true;
      const boxEnd = Math.min(cursor + box.size, bytes.length);
      const res = scanContainer(bytes, cursor + box.headerSize, boxEnd);
      if (res.foundHevc) {
        return {
          isMp4OrMov: true,
          isHevc: true,
          container: 'mp4',
          codecTag: res.codecTag,
        };
      }
      if (cursor + box.size > bytes.length) {
        // moov header is here, but truncated before finding HEVC track
        return {
          isMp4OrMov,
          isHevc: false,
          container: 'mp4',
          needsTailRange: true,
          moovOffset: fileOffset + cursor,
          reason: 'moov box truncated in buffer',
        };
      }
    } else if (cursor + box.size > bytes.length) {
      // Any top-level box (free, wide, skip, mdat, etc.) extending past buffer -> jump to next box
      moovOffset = boxNextOffset;
      break;
    }

    cursor += box.size;
  }

  if (!isMp4OrMov) {
    return { isMp4OrMov: false, isHevc: false, reason: 'Not an ISO BMFF file' };
  }

  if (!sawMoov) {
    return {
      isMp4OrMov: true,
      isHevc: false,
      needsTailRange: true,
      moovOffset,
      reason: 'moov not present in initial buffer',
    };
  }

  return {
    isMp4OrMov: true,
    isHevc: false,
    reason: 'No HEVC video track found in moov',
  };
}

/**
 * Probe a tail byte range (when moov is located at the end of the file).
 * Scans for a valid `moov` box header in `tailBytes` and inspects its track entries.
 */
export function probeTailBuffer(tailBytes: Uint8Array): ProbeResult {
  if (tailBytes.length < 16) {
    return { isMp4OrMov: true, isHevc: false, reason: 'Tail buffer too small' };
  }

  // First try walking from offset 0 in case caller fetched directly from moovOffset
  const direct = scanContainer(tailBytes, 0, tailBytes.length);
  if (direct.sawMoov) {
    return {
      isMp4OrMov: true,
      isHevc: direct.foundHevc,
      codecTag: direct.codecTag,
      reason: direct.foundHevc ? undefined : 'No HEVC track in moov',
    };
  }

  // Otherwise locate the 'moov' box signature inside the fetched tail window
  for (let i = 0; i <= tailBytes.length - 8; i++) {
    if (
      tailBytes[i + 4] === 0x6d && // 'm'
      tailBytes[i + 5] === 0x6f && // 'o'
      tailBytes[i + 6] === 0x6f && // 'o'
      tailBytes[i + 7] === 0x76    // 'v'
    ) {
      const size = readUint32(tailBytes, i);
      if (size >= 16) {
        const res = scanContainer(tailBytes, i + 8, Math.min(i + size, tailBytes.length));
        if (res.foundHevc) {
          return {
            isMp4OrMov: true,
            isHevc: true,
            container: 'mp4',
            codecTag: res.codecTag,
          };
        }
        if (i + size <= tailBytes.length) {
          return {
            isMp4OrMov: true,
            isHevc: false,
            container: 'mp4',
            reason: 'moov found in tail without HEVC track',
          };
        }
      }
    }
  }

  return {
    isMp4OrMov: true,
    isHevc: false,
    container: 'mp4',
    reason: 'moov not found in tail buffer',
  };
}

function readUint24(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
}

function getExtensionHint(urlOrName?: string): MediaContainerFormat | null {
  if (!urlOrName) return null;
  const clean = urlOrName.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.m3u8')) return 'hls';
  if (clean.endsWith('.mkv')) return 'mkv';
  if (clean.endsWith('.flv')) return 'flv';
  if (clean.endsWith('.ts') || clean.endsWith('.m2ts')) return 'ts';
  if (clean.endsWith('.mp4') || clean.endsWith('.mov') || clean.endsWith('.m4v') || clean.endsWith('.m4s')) {
    return 'mp4';
  }
  return null;
}

function hasTsSync(bytes: Uint8Array): boolean {
  for (let start = 0; start < Math.min(bytes.length, 188); start++) {
    if (bytes[start] !== 0x47) continue;
    let matches = 1;
    for (let k = 1; k <= 3; k++) {
      const idx = start + k * 188;
      if (idx >= bytes.length) break;
      if (bytes[idx] === 0x47) matches++;
      else {
        matches = 0;
        break;
      }
    }
    if (matches >= 2 && (bytes.length < 376 || matches >= 3)) {
      return true;
    }
  }
  return false;
}

/**
 * Sniff container format from leading bytes (and optional URL/filename extension).
 */
export function detectContainerFormat(
  bytes: Uint8Array,
  urlOrName?: string,
): MediaContainerFormat | null {
  if (bytes.length >= 7) {
    // Check #EXTM3U (optional UTF-8 BOM / whitespace)
    let textStart = 0;
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) textStart = 3;
    while (textStart < bytes.length && bytes[textStart] <= 0x20) textStart++;
    if (textStart + 7 <= bytes.length) {
      const head7 = String.fromCharCode(
        bytes[textStart],
        bytes[textStart + 1],
        bytes[textStart + 2],
        bytes[textStart + 3],
        bytes[textStart + 4],
        bytes[textStart + 5],
        bytes[textStart + 6],
      );
      if (head7 === '#EXTM3U') return 'hls';
    }
  }

  // EBML / Matroska magic
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return 'mkv';
  }

  // FLV magic
  if (bytes.length >= 9 && bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x56) {
    return 'flv';
  }

  // ISO BMFF (ftyp / moov / styp / moof)
  if (bytes.length >= 8) {
    const fourcc = readFourCC(bytes, 4);
    if (fourcc === 'ftyp' || fourcc === 'styp' || fourcc === 'moov' || fourcc === 'moof') {
      return 'mp4';
    }
  }

  // MPEG-TS 188-byte packet sync
  if (hasTsSync(bytes)) {
    return 'ts';
  }

  return getExtensionHint(urlOrName);
}

function probeHlsBuffer(bytes: Uint8Array): ProbeResult {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let firstSegmentUri: string | undefined;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#')) {
      const codecsMatch = /CODECS="([^"]+)"/i.exec(line);
      if (codecsMatch) {
        const codecs = codecsMatch[1].toLowerCase();
        if (codecs.includes('hvc1') || codecs.includes('hev1')) {
          return {
            isMp4OrMov: false,
            isHevc: true,
            container: 'hls',
            codecTag: codecs.includes('hev1') ? 'hev1' : 'hvc1',
          };
        }
      }
      if (line.startsWith('#EXT-X-MAP:') && !firstSegmentUri) {
        const uriMatch = /URI="([^"]+)"/i.exec(line);
        if (uriMatch) firstSegmentUri = uriMatch[1];
      }
      continue;
    }
    if (!firstSegmentUri) {
      firstSegmentUri = line;
    }
  }

  return {
    isMp4OrMov: false,
    isHevc: false,
    container: 'hls',
    needsSegmentProbe: Boolean(firstSegmentUri),
    firstSegmentUri,
    reason: 'HLS manifest requires segment/variant probe',
  };
}

function readEbmlVint(
  bytes: Uint8Array,
  offset: number,
  keepMarkerBit: boolean,
): { value: number; length: number; unknown: boolean } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > bytes.length) return null;

  let value = keepMarkerBit ? first : first & ~mask;
  let allOnes = (first & ~mask) === (~mask & 0xff);
  for (let i = 1; i < length; i++) {
    const b = bytes[offset + i];
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarkerBit && allOnes };
}

function probeMkvBuffer(bytes: Uint8Array): ProbeResult {
  let cursor = 0;
  let sawTracks = false;
  let foundVideoNonHevc = false;

  const scanTracks = (start: number, end: number): boolean => {
    let p = start;
    while (p < end) {
      const id = readEbmlVint(bytes, p, true);
      if (!id) break;
      p += id.length;
      const sz = readEbmlVint(bytes, p, false);
      if (!sz) break;
      p += sz.length;
      const elemEnd = sz.unknown ? end : Math.min(p + sz.value, end);

      if (id.value === 0xae) {
        // TrackEntry
        let tp = p;
        while (tp < elemEnd) {
          const cid = readEbmlVint(bytes, tp, true);
          if (!cid) break;
          tp += cid.length;
          const csz = readEbmlVint(bytes, tp, false);
          if (!csz) break;
          tp += csz.length;
          const cEnd = Math.min(tp + csz.value, elemEnd);
          if (cid.value === 0x86) {
            // CodecID
            const codecId = String.fromCharCode(...bytes.subarray(tp, cEnd)).replace(/\0+$/, '');
            if (codecId === 'V_MPEGH/ISO/HEVC') {
              return true;
            }
            if (codecId.startsWith('V_')) {
              foundVideoNonHevc = true;
            }
          }
          tp = cEnd;
        }
      }
      p = elemEnd;
    }
    return false;
  };

  while (cursor < bytes.length) {
    const id = readEbmlVint(bytes, cursor, true);
    if (!id) break;
    cursor += id.length;
    const sz = readEbmlVint(bytes, cursor, false);
    if (!sz) break;
    cursor += sz.length;
    const elemEnd = sz.unknown ? bytes.length : Math.min(cursor + sz.value, bytes.length);

    if (id.value === 0x18538067) {
      // Segment container: walk children inside Segment
      continue;
    }
    if (id.value === 0x1654ae6b) {
      // Tracks
      sawTracks = true;
      if (scanTracks(cursor, elemEnd)) {
        return { isMp4OrMov: false, isHevc: true, container: 'mkv', codecTag: 'hvc1' };
      }
      break;
    }
    if (id.value === 0x1f43b675) {
      // Reached Cluster without seeing Tracks
      break;
    }
    cursor = elemEnd;
  }

  if (!sawTracks) {
    return {
      isMp4OrMov: false,
      isHevc: false,
      container: 'mkv',
      needsTailRange: true,
      reason: 'MKV Tracks element not in initial buffer',
    };
  }

  return {
    isMp4OrMov: false,
    isHevc: false,
    container: 'mkv',
    reason: foundVideoNonHevc ? 'MKV video track is not HEVC' : 'No HEVC track in MKV',
  };
}

function probeFlvBuffer(bytes: Uint8Array): ProbeResult {
  if (bytes.length < 13) {
    return { isMp4OrMov: false, isHevc: false, container: 'flv', reason: 'FLV buffer too small' };
  }
  const dataOffset = readUint32(bytes, 5);
  let cursor = dataOffset + 4; // skip PreviousTagSize0

  while (cursor + 11 <= bytes.length) {
    const tagType = bytes[cursor];
    const dataSize = readUint24(bytes, cursor + 1);
    const payloadStart = cursor + 11;
    if (payloadStart + 1 > bytes.length) break;

    if (tagType === 9 && dataSize >= 2) {
      const b0 = bytes[payloadStart];
      if ((b0 & 0x80) !== 0) {
        // Enhanced FLV: IsExHeader = 1
        if (payloadStart + 5 <= bytes.length) {
          const fourCC = readFourCC(bytes, payloadStart + 1);
          if (fourCC === 'hvc1') {
            return { isMp4OrMov: false, isHevc: true, container: 'flv', codecTag: 'hvc1' };
          }
          return {
            isMp4OrMov: false,
            isHevc: false,
            container: 'flv',
            reason: `FLV Enhanced codec ${fourCC} is not HEVC`,
          };
        }
      } else {
        const codecId = b0 & 0x0f;
        if (codecId === 12) {
          return { isMp4OrMov: false, isHevc: true, container: 'flv', codecTag: 'hvc1' };
        }
        return {
          isMp4OrMov: false,
          isHevc: false,
          container: 'flv',
          reason: `FLV codecId ${codecId} is not HEVC`,
        };
      }
    }

    const next = payloadStart + dataSize + 4;
    if (next <= cursor || next > bytes.length) break;
    cursor = next;
  }

  return {
    isMp4OrMov: false,
    isHevc: false,
    container: 'flv',
    reason: 'No video tag found in initial FLV buffer',
  };
}

function probeMpegTsBuffer(bytes: Uint8Array): ProbeResult {
  let syncStart = 0;
  while (syncStart < Math.min(bytes.length, 188) && bytes[syncStart] !== 0x47) {
    syncStart++;
  }
  if (syncStart + 188 > bytes.length) {
    return { isMp4OrMov: false, isHevc: false, container: 'ts', reason: 'TS buffer too small' };
  }

  const pmtPids = new Set<number>();
  let sawPmt = false;

  for (let off = syncStart; off + 188 <= bytes.length; off += 188) {
    if (bytes[off] !== 0x47) continue;
    const pusi = (bytes[off + 1] & 0x40) !== 0;
    const pid = ((bytes[off + 1] & 0x1f) << 8) | bytes[off + 2];
    const afc = (bytes[off + 3] >> 4) & 0x03;
    if (afc === 0 || afc === 2) continue;

    let payloadOff = off + 4;
    if (afc === 3) {
      const afLen = bytes[payloadOff];
      payloadOff += 1 + afLen;
    }
    if (payloadOff >= off + 188) continue;

    if (pid === 0 && pusi) {
      const pointer = bytes[payloadOff];
      const tbl = payloadOff + 1 + pointer;
      if (tbl + 8 <= off + 188 && bytes[tbl] === 0x00) {
        const secLen = ((bytes[tbl + 1] & 0x0f) << 8) | bytes[tbl + 2];
        const end = Math.min(tbl + 3 + secLen - 4, off + 188);
        for (let p = tbl + 8; p + 4 <= end; p += 4) {
          const progNum = (bytes[p] << 8) | bytes[p + 1];
          const pmtPid = ((bytes[p + 2] & 0x1f) << 8) | bytes[p + 3];
          if (progNum !== 0) pmtPids.add(pmtPid);
        }
      }
    } else if (pmtPids.has(pid) && pusi) {
      const pointer = bytes[payloadOff];
      const tbl = payloadOff + 1 + pointer;
      if (tbl + 12 <= off + 188 && bytes[tbl] === 0x02) {
        sawPmt = true;
        const secLen = ((bytes[tbl + 1] & 0x0f) << 8) | bytes[tbl + 2];
        const end = Math.min(tbl + 3 + secLen - 4, off + 188);
        const progInfoLen = ((bytes[tbl + 10] & 0x0f) << 8) | bytes[tbl + 11];
        let p = tbl + 12 + progInfoLen;
        while (p + 5 <= end) {
          const streamType = bytes[p];
          if (streamType === 0x24) {
            return { isMp4OrMov: false, isHevc: true, container: 'ts', codecTag: 'hvc1' };
          }
          const esInfoLen = ((bytes[p + 3] & 0x0f) << 8) | bytes[p + 4];
          p += 5 + esInfoLen;
        }
      }
    }
  }

  return {
    isMp4OrMov: false,
    isHevc: false,
    container: 'ts',
    reason: sawPmt ? 'PMT does not contain HEVC (0x24)' : 'No PMT found in initial TS buffer',
  };
}

/**
 * Multi-format HEVC probe covering MP4/MOV, MKV, FLV, MPEG-TS, and HLS playlists.
 */
export function probeMediaBuffer(
  bytes: Uint8Array,
  urlOrName?: string,
  fileOffset = 0,
): ProbeResult {
  const format = detectContainerFormat(bytes, urlOrName);
  switch (format) {
    case 'hls':
      return probeHlsBuffer(bytes);
    case 'mkv':
      return probeMkvBuffer(bytes);
    case 'flv':
      return probeFlvBuffer(bytes);
    case 'ts':
      return probeMpegTsBuffer(bytes);
    case 'mp4':
    default: {
      const mp4 = probeMp4Buffer(bytes, fileOffset);
      if (mp4.isMp4OrMov) {
        return { ...mp4, container: 'mp4' };
      }
      return mp4;
    }
  }
}
