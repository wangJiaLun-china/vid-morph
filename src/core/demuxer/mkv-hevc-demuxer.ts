import type {
  AudioTrackMeta,
  DemuxedAudioSample,
  DemuxedVideoSample,
  HevcVideoTrackMeta,
} from '../decoders/types';
import { parseHvcC, parseHevcSps, sanitizeHvcC } from './hevc-nal-converter';
import type { DemuxerCallbacks, HevcDemuxer } from './types';

// EBML IDs
const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_DEFAULT_DURATION = 0x23e383;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_VIDEO = 0xe0;
const ID_PIXEL_WIDTH = 0xb0;
const ID_PIXEL_HEIGHT = 0xba;
const ID_AUDIO = 0xe1;
const ID_SAMPLING_FREQ = 0xb5;
const ID_CHANNELS = 0x9f;
const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_CLUSTER_POS = 0xf1;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCK_DURATION = 0x9b;

interface MkvTrackDef {
  number: number;
  type: number; // 1=video, 2=audio
  codecId: string;
  codecPrivate?: Uint8Array;
  defaultDurationNs: number;
  width: number;
  height: number;
  sampleRate: number;
  channels: number;
}

function readVint(
  buf: Uint8Array,
  offset: number,
  keepMarker: boolean,
): { value: number; length: number; unknown: boolean } | null {
  if (offset >= buf.byteLength) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > buf.byteLength) return null;

  let value = keepMarker ? first : first & ~mask;
  let allOnes = (first & ~mask) === (~mask & 0xff);
  for (let i = 1; i < length; i++) {
    const b = buf[offset + i];
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

function readUint(buf: Uint8Array, start: number, end: number): number {
  let val = 0;
  for (let i = start; i < end; i++) {
    val = val * 256 + buf[i];
  }
  return val;
}

function readFloat(buf: Uint8Array, start: number, end: number): number {
  const len = end - start;
  const dv = new DataView(buf.buffer, buf.byteOffset + start, len);
  if (len === 4) return dv.getFloat32(0, false);
  if (len === 8) return dv.getFloat64(0, false);
  return 0;
}

function readAscii(buf: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end; i++) {
    if (buf[i] === 0) break;
    s += String.fromCharCode(buf[i]);
  }
  return s;
}

function mapMkvAudioCodec(codecId: string): string | null {
  if (codecId.startsWith('A_AAC')) return 'mp4a.40.2';
  if (codecId === 'A_OPUS') return 'opus';
  if (codecId === 'A_MPEG/L3') return 'mp3';
  if (codecId === 'A_FLAC') return 'flac';
  if (codecId === 'A_VORBIS') return 'vorbis';
  return null;
}

export class MkvHevcDemuxer implements HevcDemuxer {
  private readonly callbacks: DemuxerCallbacks;
  private buffer = new Uint8Array(0);
  private bufferFileOffset = 0;
  private destroyed = false;

  private segmentDataOffset = 0;
  private inSegment = false;
  private inCluster = false;
  private clusterEndFileOffset: number | null = null;
  private currentClusterOffset = 0;
  private currentClusterTime = 0;

  private timestampScaleNs = 1_000_000;
  private durationRaw = 0;
  private durationSec = 0;

  private videoTrackDef: MkvTrackDef | null = null;
  private audioTrackDef: MkvTrackDef | null = null;
  private videoTrackMeta: HevcVideoTrackMeta | null = null;
  private audioTrackMeta: AudioTrackMeta | null = null;
  private readyFired = false;

  private cues: Array<{ timeSec: number; offset: number }> = [];
  private clusters: Array<{ timeSec: number; offset: number }> = [];

  constructor(callbacks: DemuxerCallbacks) {
    this.callbacks = callbacks;
  }

  appendBuffer(chunk: Uint8Array, fileStart: number): number | undefined {
    if (this.destroyed || chunk.byteLength === 0) return undefined;

    if (this.buffer.byteLength === 0) {
      this.buffer = chunk.slice();
      this.bufferFileOffset = fileStart;
    } else if (fileStart === this.bufferFileOffset + this.buffer.byteLength) {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
      merged.set(this.buffer, 0);
      merged.set(chunk, this.buffer.byteLength);
      this.buffer = merged;
    } else {
      // Discontinuous append (e.g. after seek)
      this.buffer = chunk.slice();
      this.bufferFileOffset = fileStart;
    }

    try {
      this.parseLoop();
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    }
    return undefined;
  }

  private parseLoop(): void {
    let cursor = 0;
    const len = this.buffer.byteLength;

    while (cursor < len && !this.destroyed) {
      const absOffset = this.bufferFileOffset + cursor;
      if (this.inCluster && this.clusterEndFileOffset !== null && absOffset >= this.clusterEndFileOffset) {
        this.inCluster = false;
        this.clusterEndFileOffset = null;
      }

      const id = readVint(this.buffer, cursor, true);
      if (!id) break;
      const sz = readVint(this.buffer, cursor + id.length, false);
      if (!sz) break;

      const headerLen = id.length + sz.length;
      const payloadStart = cursor + headerLen;
      const payloadSize = sz.unknown ? -1 : sz.value;

      // Master container elements we step into immediately without waiting for full child data
      if (id.value === ID_SEGMENT) {
        this.inSegment = true;
        this.segmentDataOffset = this.bufferFileOffset + payloadStart;
        cursor = payloadStart;
        continue;
      }

      if (id.value === ID_CLUSTER) {
        this.inCluster = true;
        this.currentClusterOffset = this.bufferFileOffset + cursor;
        this.clusterEndFileOffset =
          payloadSize >= 0 ? this.bufferFileOffset + payloadStart + payloadSize : null;
        cursor = payloadStart;
        continue;
      }

      // If we hit a non-cluster top-level element while inside a cluster of unknown size, close cluster
      if (
        this.inCluster &&
        (id.value === ID_CUES || id.value === ID_TRACKS || id.value === ID_INFO || id.value === ID_EBML)
      ) {
        this.inCluster = false;
        this.clusterEndFileOffset = null;
      }

      if (payloadSize < 0) {
        // Unknown size on an unexpected element: advance past header
        cursor = payloadStart;
        continue;
      }

      const elemEnd = payloadStart + payloadSize;
      if (elemEnd > len) {
        // Wait for more bytes
        break;
      }

      const payload = this.buffer.subarray(payloadStart, elemEnd);

      switch (id.value) {
        case ID_INFO:
          this.parseInfo(payload);
          break;
        case ID_TRACKS:
          this.parseTracks(payload);
          break;
        case ID_CUES:
          this.parseCues(payload);
          break;
        case ID_CLUSTER_TIMESTAMP:
          this.currentClusterTime = readUint(payload, 0, payload.byteLength);
          if (
            this.clusters.length === 0 ||
            this.clusters[this.clusters.length - 1].offset !== this.currentClusterOffset
          ) {
            this.clusters.push({
              timeSec: (this.currentClusterTime * this.timestampScaleNs) / 1e9,
              offset: this.currentClusterOffset,
            });
          }
          break;
        case ID_SIMPLE_BLOCK:
          this.parseBlock(payload, true, undefined);
          break;
        case ID_BLOCK_GROUP:
          this.parseBlockGroup(payload);
          break;
        default:
          // Skip other elements (EBML header, SeekHead, Tags, Void, etc.)
          break;
      }

      cursor = elemEnd;
    }

    if (cursor > 0) {
      this.buffer = this.buffer.slice(cursor);
      this.bufferFileOffset += cursor;
    }
  }

  private parseInfo(data: Uint8Array): void {
    let p = 0;
    while (p < data.byteLength) {
      const id = readVint(data, p, true);
      if (!id) break;
      const sz = readVint(data, p + id.length, false);
      if (!sz || sz.unknown) break;
      const start = p + id.length + sz.length;
      const end = Math.min(start + sz.value, data.byteLength);
      if (id.value === ID_TIMESTAMP_SCALE) {
        this.timestampScaleNs = readUint(data, start, end) || 1_000_000;
      } else if (id.value === ID_DURATION) {
        this.durationRaw = readFloat(data, start, end);
      }
      p = end;
    }
    if (this.durationRaw > 0) {
      this.durationSec = (this.durationRaw * this.timestampScaleNs) / 1e9;
    }
  }

  private parseTracks(data: Uint8Array): void {
    let p = 0;
    while (p < data.byteLength) {
      const id = readVint(data, p, true);
      if (!id) break;
      const sz = readVint(data, p + id.length, false);
      if (!sz || sz.unknown) break;
      const start = p + id.length + sz.length;
      const end = Math.min(start + sz.value, data.byteLength);
      if (id.value === ID_TRACK_ENTRY) {
        const track = this.parseTrackEntry(data.subarray(start, end));
        if (track.type === 1 && track.codecId === 'V_MPEGH/ISO/HEVC' && !this.videoTrackDef) {
          this.videoTrackDef = track;
        } else if (track.type === 2 && !this.audioTrackDef && mapMkvAudioCodec(track.codecId)) {
          this.audioTrackDef = track;
        }
      }
      p = end;
    }

    if (!this.videoTrackDef) {
      throw new Error('No V_MPEGH/ISO/HEVC video track found in MKV');
    }
    if (!this.videoTrackDef.codecPrivate || this.videoTrackDef.codecPrivate.byteLength < 23) {
      throw new Error('MKV HEVC track is missing hvcC CodecPrivate');
    }

    const hvcCBytes = sanitizeHvcC(this.videoTrackDef.codecPrivate);
    const parsedHvcC = parseHvcC(hvcCBytes);
    let codec = `hvc1.${parsedHvcC.generalProfileIdc}.6.L${parsedHvcC.generalLevelIdc}.B0`;
    let width = this.videoTrackDef.width;
    let height = this.videoTrackDef.height;

    const sps = parsedHvcC.paramSets.find((ps) => ps.byteLength > 0 && ((ps[0] >> 1) & 0x3f) === 33);
    if (sps) {
      try {
        const parsedSps = parseHevcSps(sps);
        codec = parsedSps.codec;
        if (width === 0) width = parsedSps.width;
        if (height === 0) height = parsedSps.height;
      } catch {
        // Keep fallback metadata
      }
    }

    const fps =
      this.videoTrackDef.defaultDurationNs > 0
        ? Math.round((1e9 / this.videoTrackDef.defaultDurationNs) * 100) / 100
        : 30;

    this.videoTrackMeta = {
      id: this.videoTrackDef.number,
      codec,
      codecTag: 'hvc1',
      width,
      height,
      timescale: Math.round(1e9 / this.timestampScaleNs),
      durationSec: this.durationSec,
      fps,
      hvcCBytes,
      parsedHvcC,
    };

    if (this.audioTrackDef) {
      const mappedCodec = mapMkvAudioCodec(this.audioTrackDef.codecId)!;
      this.audioTrackMeta = {
        id: this.audioTrackDef.number,
        codec: mappedCodec,
        sampleRate: this.audioTrackDef.sampleRate || 48000,
        channelCount: this.audioTrackDef.channels || 2,
        timescale: Math.round(1e9 / this.timestampScaleNs),
        durationSec: this.durationSec,
        description: this.audioTrackDef.codecPrivate,
      };
    }

    if (!this.readyFired) {
      this.readyFired = true;
      this.callbacks.onReady({
        container: 'mkv',
        videoTrack: this.videoTrackMeta,
        audioTrack: this.audioTrackMeta,
        durationSec: this.durationSec,
      });
    }
  }

  private parseTrackEntry(data: Uint8Array): MkvTrackDef {
    const def: MkvTrackDef = {
      number: 0,
      type: 0,
      codecId: '',
      defaultDurationNs: 0,
      width: 0,
      height: 0,
      sampleRate: 48000,
      channels: 2,
    };

    let p = 0;
    while (p < data.byteLength) {
      const id = readVint(data, p, true);
      if (!id) break;
      const sz = readVint(data, p + id.length, false);
      if (!sz || sz.unknown) break;
      const start = p + id.length + sz.length;
      const end = Math.min(start + sz.value, data.byteLength);

      switch (id.value) {
        case ID_TRACK_NUMBER:
          def.number = readUint(data, start, end);
          break;
        case ID_TRACK_TYPE:
          def.type = readUint(data, start, end);
          break;
        case ID_DEFAULT_DURATION:
          def.defaultDurationNs = readUint(data, start, end);
          break;
        case ID_CODEC_ID:
          def.codecId = readAscii(data, start, end);
          break;
        case ID_CODEC_PRIVATE:
          def.codecPrivate = data.slice(start, end);
          break;
        case ID_VIDEO:
          this.parseVideoSettings(data.subarray(start, end), def);
          break;
        case ID_AUDIO:
          this.parseAudioSettings(data.subarray(start, end), def);
          break;
      }
      p = end;
    }
    return def;
  }

  private parseVideoSettings(data: Uint8Array, def: MkvTrackDef): void {
    let p = 0;
    while (p < data.byteLength) {
      const id = readVint(data, p, true);
      if (!id) break;
      const sz = readVint(data, p + id.length, false);
      if (!sz || sz.unknown) break;
      const start = p + id.length + sz.length;
      const end = Math.min(start + sz.value, data.byteLength);
      if (id.value === ID_PIXEL_WIDTH) def.width = readUint(data, start, end);
      else if (id.value === ID_PIXEL_HEIGHT) def.height = readUint(data, start, end);
      p = end;
    }
  }

  private parseAudioSettings(data: Uint8Array, def: MkvTrackDef): void {
    let p = 0;
    while (p < data.byteLength) {
      const id = readVint(data, p, true);
      if (!id) break;
      const sz = readVint(data, p + id.length, false);
      if (!sz || sz.unknown) break;
      const start = p + id.length + sz.length;
      const end = Math.min(start + sz.value, data.byteLength);
      if (id.value === ID_SAMPLING_FREQ) def.sampleRate = Math.round(readFloat(data, start, end));
      else if (id.value === ID_CHANNELS) def.channels = readUint(data, start, end);
      p = end;
    }
  }

  private parseCues(data: Uint8Array): void {
    let p = 0;
    while (p < data.byteLength) {
      const id = readVint(data, p, true);
      if (!id) break;
      const sz = readVint(data, p + id.length, false);
      if (!sz || sz.unknown) break;
      const start = p + id.length + sz.length;
      const end = Math.min(start + sz.value, data.byteLength);
      if (id.value === ID_CUE_POINT) {
        let cueTime = 0;
        let clusterPos: number | null = null;
        let cp = start;
        while (cp < end) {
          const cid = readVint(data, cp, true);
          if (!cid) break;
          const csz = readVint(data, cp + cid.length, false);
          if (!csz || csz.unknown) break;
          const cs = cp + cid.length + csz.length;
          const ce = Math.min(cs + csz.value, end);
          if (cid.value === ID_CUE_TIME) {
            cueTime = readUint(data, cs, ce);
          } else if (cid.value === ID_CUE_TRACK_POSITIONS) {
            let tp = cs;
            while (tp < ce) {
              const tid = readVint(data, tp, true);
              if (!tid) break;
              const tsz = readVint(data, tp + tid.length, false);
              if (!tsz || tsz.unknown) break;
              const ts = tp + tid.length + tsz.length;
              const te = Math.min(ts + tsz.value, ce);
              if (tid.value === ID_CUE_CLUSTER_POS && clusterPos === null) {
                clusterPos = readUint(data, ts, te);
              }
              tp = te;
            }
          }
          cp = ce;
        }
        if (clusterPos !== null) {
          this.cues.push({
            timeSec: (cueTime * this.timestampScaleNs) / 1e9,
            offset: (this.inSegment ? this.segmentDataOffset : 0) + clusterPos,
          });
        }
      }
      p = end;
    }
  }

  private parseBlockGroup(data: Uint8Array): void {
    let blockPayload: Uint8Array | null = null;
    let blockDurationUs: number | undefined;
    let hasReference = false;

    let p = 0;
    while (p < data.byteLength) {
      const id = readVint(data, p, true);
      if (!id) break;
      const sz = readVint(data, p + id.length, false);
      if (!sz || sz.unknown) break;
      const start = p + id.length + sz.length;
      const end = Math.min(start + sz.value, data.byteLength);
      if (id.value === ID_BLOCK) {
        blockPayload = data.subarray(start, end);
      } else if (id.value === ID_BLOCK_DURATION) {
        const rawDur = readUint(data, start, end);
        blockDurationUs = Math.round((rawDur * this.timestampScaleNs) / 1000);
      } else if (id.value === 0xfb) {
        // ReferenceBlock
        hasReference = true;
      }
      p = end;
    }

    if (blockPayload) {
      this.parseBlock(blockPayload, false, blockDurationUs, !hasReference);
    }
  }

  private parseBlock(
    data: Uint8Array,
    isSimpleBlock: boolean,
    explicitDurationUs?: number,
    blockGroupKeyframe = false,
  ): void {
    const trackVint = readVint(data, 0, false);
    if (!trackVint) return;
    const headerLen = trackVint.length + 3;
    if (data.byteLength < headerLen) return;

    const trackNum = trackVint.value;
    const isVideo = this.videoTrackDef && trackNum === this.videoTrackDef.number;
    const isAudio = this.audioTrackDef && trackNum === this.audioTrackDef.number;
    if (!isVideo && !isAudio) return;

    const relTime = ((data[trackVint.length] << 8) | data[trackVint.length + 1]);
    const signedRel = relTime >= 0x8000 ? relTime - 0x10000 : relTime;
    const flags = data[trackVint.length + 2];

    const keyframe = isSimpleBlock ? (flags & 0x80) !== 0 : blockGroupKeyframe;
    const lacing = (flags >> 1) & 0x03;

    const basePtsUs = Math.max(
      0,
      Math.round(((this.currentClusterTime + signedRel) * this.timestampScaleNs) / 1000),
    );
    const frames = this.extractLacedFrames(data.subarray(headerLen), lacing);

    if (isVideo && this.videoTrackMeta) {
      const defaultDurUs =
        explicitDurationUs ??
        (this.videoTrackDef!.defaultDurationNs > 0
          ? Math.round(this.videoTrackDef!.defaultDurationNs / 1000)
          : Math.round(1_000_000 / this.videoTrackMeta.fps));
      const samples: DemuxedVideoSample[] = [];
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        if (f.byteLength === 0) continue;
        const ptsUs = basePtsUs + i * defaultDurUs;
        samples.push({
          data: new Uint8Array(f),
          isKeyframe: i === 0 && keyframe,
          ptsUs,
          dtsUs: ptsUs,
          durationUs: defaultDurUs,
        });
      }
      if (samples.length > 0) {
        this.callbacks.onVideoSamples(samples);
      }
    } else if (isAudio && this.audioTrackMeta) {
      const defaultDurUs =
        explicitDurationUs ??
        (this.audioTrackDef!.defaultDurationNs > 0
          ? Math.round(this.audioTrackDef!.defaultDurationNs / 1000)
          : 23219);
      const samples: DemuxedAudioSample[] = [];
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        if (f.byteLength === 0) continue;
        samples.push({
          data: new Uint8Array(f),
          isKeyframe: true,
          ptsUs: basePtsUs + i * defaultDurUs,
          durationUs: defaultDurUs,
        });
      }
      if (samples.length > 0) {
        this.callbacks.onAudioSamples(samples);
      }
    }
  }

  private extractLacedFrames(payload: Uint8Array, lacing: number): Uint8Array[] {
    if (lacing === 0 || payload.byteLength < 2) {
      return [payload];
    }
    const frameCount = payload[0] + 1;
    let cursor = 1;

    if (lacing === 2) {
      // Fixed-size lacing
      const totalData = payload.byteLength - cursor;
      const frameSize = Math.floor(totalData / frameCount);
      const out: Uint8Array[] = [];
      for (let i = 0; i < frameCount; i++) {
        const start = cursor + i * frameSize;
        const end = i === frameCount - 1 ? payload.byteLength : start + frameSize;
        out.push(payload.subarray(start, end));
      }
      return out;
    }

    const sizes: number[] = [];
    if (lacing === 1) {
      // Xiph lacing
      for (let i = 0; i < frameCount - 1; i++) {
        let size = 0;
        while (cursor < payload.byteLength) {
          const b = payload[cursor++];
          size += b;
          if (b !== 255) break;
        }
        sizes.push(size);
      }
    } else if (lacing === 3) {
      // EBML lacing
      const first = readVint(payload, cursor, false);
      if (!first) return [payload];
      cursor += first.length;
      let prevSize = first.value;
      sizes.push(prevSize);

      for (let i = 1; i < frameCount - 1; i++) {
        const delta = readVint(payload, cursor, false);
        if (!delta) break;
        cursor += delta.length;
        // Signed EBML bias: 2^(7*len - 1) - 1
        const bias = Math.pow(2, 7 * delta.length - 1) - 1;
        prevSize += delta.value - bias;
        sizes.push(prevSize);
      }
    }

    const out: Uint8Array[] = [];
    for (const s of sizes) {
      const end = Math.min(cursor + s, payload.byteLength);
      out.push(payload.subarray(cursor, end));
      cursor = end;
    }
    if (cursor <= payload.byteLength) {
      out.push(payload.subarray(cursor));
    }
    return out;
  }

  flush(): void {
    // Cluster blocks are emitted immediately upon receipt
  }

  seek(timeSec: number): { offset: number; time: number } | null {
    const list = this.cues.length > 0 ? this.cues : this.clusters;
    if (list.length === 0) return null;

    let chosen = list[0];
    for (const entry of list) {
      if (entry.timeSec <= timeSec) {
        chosen = entry;
      } else {
        break;
      }
    }

    this.buffer = new Uint8Array(0);
    this.bufferFileOffset = chosen.offset;
    this.inCluster = false;
    this.clusterEndFileOffset = null;
    return { offset: chosen.offset, time: chosen.timeSec };
  }

  destroy(): void {
    this.destroyed = true;
    this.buffer = new Uint8Array(0);
  }
}
