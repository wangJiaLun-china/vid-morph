import type { MediaChunk, MediaSourceAdapter } from '../loader/media-loader';
import type { Mp4HevcDemuxer } from './mp4-hevc-demuxer';

export interface Mp4BootstrapResult {
  bootstrapped: boolean;
  nextOffset: number;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readU64(bytes: Uint8Array, offset: number): number {
  const hi = readU32(bytes, offset);
  const lo = readU32(bytes, offset + 4);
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

/**
 * Work around MP4Box v2.6.0 stalling on large incomplete `free`/`mdat` boxes before a trailing `moov`.
 * Walks top-level ISO BMFF headers via tiny range reads; if `moov` sits past `headChunk`, feeds
 * `ftyp`, a 16-byte synthetic `mdat` bridge, and the complete `moov` box directly to MP4Box.
 */
export async function bootstrapMp4MoovIfNeeded(
  adapter: MediaSourceAdapter,
  headChunk: MediaChunk,
  demuxer: Mp4HevcDemuxer,
  totalSize: number | null,
  signal?: AbortSignal,
): Promise<Mp4BootstrapResult> {
  const readBytes = async (offset: number, length: number): Promise<Uint8Array> => {
    if (
      offset >= headChunk.offset &&
      offset + length <= headChunk.offset + headChunk.data.byteLength
    ) {
      const rel = offset - headChunk.offset;
      return headChunk.data.subarray(rel, rel + length);
    }
    const res = await adapter.readRange(offset, length, signal);
    if (res.totalSize !== null && totalSize === null) {
      totalSize = res.totalSize;
    }
    return res.data;
  };

  let pos = 0;
  let ftypEnd = 0;
  let moovStart: number | null = null;
  let moovSize = 0;

  for (let i = 0; i < 32; i++) {
    if (totalSize !== null && pos + 8 > totalSize) break;
    const hdr = await readBytes(pos, 16);
    if (hdr.byteLength < 8) break;

    const rawSize = readU32(hdr, 0);
    const type = readFourCC(hdr, 4);
    let boxSize = rawSize;

    if (rawSize === 1) {
      if (hdr.byteLength < 16) break;
      boxSize = readU64(hdr, 8);
      if (boxSize < 16) break;
    } else if (rawSize === 0) {
      if (totalSize === null || totalSize <= pos) break;
      boxSize = totalSize - pos;
    } else if (rawSize < 8) {
      break;
    }

    if (i === 0 && type === 'ftyp') {
      ftypEnd = pos + boxSize;
    }

    if (type === 'moov') {
      moovStart = pos;
      moovSize = boxSize;
      break;
    }

    pos += boxSize;
  }

  if (moovStart === null || moovSize <= 0) {
    return { bootstrapped: false, nextOffset: 0 };
  }

  // Faststart MP4: moov is completely inside the initial chunk
  if (moovStart + moovSize <= headChunk.offset + headChunk.data.byteLength) {
    return { bootstrapped: false, nextOffset: 0 };
  }

  // Feed leading ftyp (if present)
  if (ftypEnd > 0) {
    const ftypBytes = await readBytes(0, ftypEnd);
    demuxer.appendBuffer(ftypBytes, 0);
  }

  // Bridge any gap between ftypEnd and moovStart (e.g. huge `free` + `mdat`) with a synthetic 64-bit mdat header
  const gapSize = moovStart - ftypEnd;
  if (gapSize >= 16) {
    const bridge = new Uint8Array(16);
    const dv = new DataView(bridge.buffer);
    dv.setUint32(0, 1, false);
    bridge.set([0x6d, 0x64, 0x61, 0x74], 4); // 'mdat'
    dv.setUint32(8, Math.floor(gapSize / 0x100000000), false);
    dv.setUint32(12, gapSize >>> 0, false);
    demuxer.appendBuffer(bridge, ftypEnd);
  }

  // Feed complete moov box in 512KB chunks at its exact fileStart
  const MOOV_CHUNK = 512 * 1024;
  let fed = 0;
  while (fed < moovSize) {
    const len = Math.min(MOOV_CHUNK, moovSize - fed);
    const slice = await readBytes(moovStart + fed, len);
    if (slice.byteLength === 0) break;
    demuxer.appendBuffer(slice, moovStart + fed);
    fed += slice.byteLength;
  }

  if (!demuxer.getVideoTrack()) {
    // moov did not produce an HEVC track; let normal error/fallback handle it
    return { bootstrapped: false, nextOffset: 0 };
  }

  const seekInfo = demuxer.seek(0);
  return {
    bootstrapped: true,
    nextOffset: seekInfo.offset,
  };
}
