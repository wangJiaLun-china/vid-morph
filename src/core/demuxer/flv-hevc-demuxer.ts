import type {
  AudioTrackMeta,
  DemuxedAudioSample,
  DemuxedVideoSample,
  HevcVideoTrackMeta,
} from '../decoders/types';
import { parseHvcC, parseHevcSps, sanitizeHvcC } from './hevc-nal-converter';
import type { DemuxerCallbacks, HevcDemuxer } from './types';

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function parseAudioSpecificConfig(asc: Uint8Array): { sampleRate: number; channelCount: number } {
  if (asc.byteLength < 2) {
    return { sampleRate: 44100, channelCount: 2 };
  }
  const freqIdx = ((asc[0] & 0x07) << 1) | ((asc[1] & 0x80) >> 7);
  const channelCfg = (asc[1] >> 3) & 0x0f;
  return {
    sampleRate: AAC_SAMPLE_RATES[freqIdx] ?? 44100,
    channelCount: channelCfg > 0 ? channelCfg : 2,
  };
}

function readUint24(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2];
}

function readInt24(buf: Uint8Array, offset: number): number {
  const u = readUint24(buf, offset);
  return u & 0x800000 ? u - 0x1000000 : u;
}

function readUint32(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

interface FlvMetaData {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  keyframes: Array<{ timeSec: number; offset: number }>;
}

function parseAmf0Metadata(data: Uint8Array): FlvMetaData {
  const meta: FlvMetaData = {
    durationSec: 0,
    width: 0,
    height: 0,
    fps: 30,
    keyframes: [],
  };

  let p = 0;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

  const readString = (lenBytes: 2 | 4): string => {
    const len = lenBytes === 2 ? dv.getUint16(p, false) : dv.getUint32(p, false);
    p += lenBytes;
    const end = Math.min(p + len, data.byteLength);
    let s = '';
    for (let i = p; i < end; i++) s += String.fromCharCode(data[i]);
    p = end;
    return s;
  };

  const readValue = (): unknown => {
    if (p >= data.byteLength) return undefined;
    const type = data[p++];
    switch (type) {
      case 0: {
        // Number (double)
        if (p + 8 > data.byteLength) return 0;
        const val = dv.getFloat64(p, false);
        p += 8;
        return val;
      }
      case 1: {
        // Boolean
        return p < data.byteLength ? data[p++] !== 0 : false;
      }
      case 2:
        return readString(2);
      case 3: {
        // Object
        const obj: Record<string, unknown> = {};
        while (p + 2 < data.byteLength) {
          if (data[p] === 0 && data[p + 1] === 0 && data[p + 2] === 9) {
            p += 3;
            break;
          }
          const key = readString(2);
          obj[key] = readValue();
        }
        return obj;
      }
      case 8: {
        // ECMA Array
        if (p + 4 > data.byteLength) return {};
        p += 4;
        const obj: Record<string, unknown> = {};
        while (p + 2 < data.byteLength) {
          if (data[p] === 0 && data[p + 1] === 0 && data[p + 2] === 9) {
            p += 3;
            break;
          }
          const key = readString(2);
          obj[key] = readValue();
        }
        return obj;
      }
      case 10: {
        // Strict Array
        if (p + 4 > data.byteLength) return [];
        const count = dv.getUint32(p, false);
        p += 4;
        const arr: unknown[] = [];
        for (let i = 0; i < count && p < data.byteLength; i++) {
          arr.push(readValue());
        }
        return arr;
      }
      case 11: {
        // Date
        p += 10;
        return 0;
      }
      case 12:
        return readString(4);
      default:
        return undefined;
    }
  };

  try {
    const name = readValue();
    if (name !== 'onMetaData') return meta;
    const obj = readValue() as Record<string, unknown> | undefined;
    if (!obj || typeof obj !== 'object') return meta;

    if (typeof obj.duration === 'number' && Number.isFinite(obj.duration)) {
      meta.durationSec = obj.duration;
    }
    if (typeof obj.width === 'number') meta.width = obj.width;
    if (typeof obj.height === 'number') meta.height = obj.height;
    if (typeof obj.framerate === 'number' && obj.framerate > 0) meta.fps = obj.framerate;

    const kf = obj.keyframes as { times?: unknown[]; filepositions?: unknown[] } | undefined;
    if (kf && Array.isArray(kf.times) && Array.isArray(kf.filepositions)) {
      const len = Math.min(kf.times.length, kf.filepositions.length);
      for (let i = 0; i < len; i++) {
        const t = kf.times[i];
        const pos = kf.filepositions[i];
        if (typeof t === 'number' && typeof pos === 'number') {
          meta.keyframes.push({ timeSec: t, offset: pos });
        }
      }
    }
  } catch {
    // Ignore malformed metadata
  }
  return meta;
}

export class FlvHevcDemuxer implements HevcDemuxer {
  private readonly callbacks: DemuxerCallbacks;
  private buffer = new Uint8Array(0);
  private bufferFileOffset = 0;
  private headerParsed = false;
  private destroyed = false;

  private meta: FlvMetaData = {
    durationSec: 0,
    width: 0,
    height: 0,
    fps: 30,
    keyframes: [],
  };

  private videoTrackMeta: HevcVideoTrackMeta | null = null;
  private audioTrackMeta: AudioTrackMeta | null = null;
  private readyFired = false;

  private pendingVideoSamples: DemuxedVideoSample[] = [];
  private pendingAudioSamples: DemuxedAudioSample[] = [];
  private observedKeyframes: Array<{ timeSec: number; offset: number }> = [];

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
      this.buffer = chunk.slice();
      this.bufferFileOffset = fileStart;
    }

    try {
      this.parseTags();
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    }
    return undefined;
  }

  private parseTags(): void {
    let cursor = 0;

    if (!this.headerParsed) {
      if (this.buffer.byteLength < 13) return;
      if (
        this.buffer[0] !== 0x46 ||
        this.buffer[1] !== 0x4c ||
        this.buffer[2] !== 0x56
      ) {
        throw new Error('Invalid FLV header signature');
      }
      const dataOffset = readUint32(this.buffer, 5);
      if (this.buffer.byteLength < dataOffset + 4) return;
      cursor = dataOffset + 4; // skip PreviousTagSize0
      this.headerParsed = true;
    }

    while (cursor + 11 <= this.buffer.byteLength && !this.destroyed) {
      const tagType = this.buffer[cursor];
      const dataSize = readUint24(this.buffer, cursor + 1);
      const tsLow = readUint24(this.buffer, cursor + 4);
      const tsExt = this.buffer[cursor + 7];
      const dtsMs = ((tsExt << 24) | tsLow) >>> 0;
      const totalTagSize = 11 + dataSize + 4; // header + payload + PreviousTagSize

      if (cursor + totalTagSize > this.buffer.byteLength) {
        break;
      }

      const tagFileOffset = this.bufferFileOffset + cursor;
      const payload = this.buffer.subarray(cursor + 11, cursor + 11 + dataSize);

      if (tagType === 18) {
        this.meta = parseAmf0Metadata(payload);
      } else if (tagType === 9) {
        this.handleVideoTag(payload, dtsMs, tagFileOffset);
      } else if (tagType === 8) {
        this.handleAudioTag(payload, dtsMs);
      }

      cursor += totalTagSize;
    }

    if (cursor > 0) {
      this.buffer = this.buffer.slice(cursor);
      this.bufferFileOffset += cursor;
    }

    this.flushPendingIfReady();
  }

  private handleVideoTag(payload: Uint8Array, dtsMs: number, tagFileOffset: number): void {
    if (payload.byteLength < 2) return;
    const b0 = payload[0];
    const isEnhanced = (b0 & 0x80) !== 0;

    let isKeyframe = false;
    let isSequenceHeader = false;
    let ctsMs = 0;
    let dataOffset = 0;

    if (isEnhanced) {
      const frameType = (b0 >> 4) & 0x07;
      const packetType = b0 & 0x0f;
      isKeyframe = frameType === 1;
      if (payload.byteLength < 5) return;
      const fourCC = String.fromCharCode(payload[1], payload[2], payload[3], payload[4]);
      if (fourCC !== 'hvc1') {
        throw new Error(`Unsupported Enhanced FLV video codec: ${fourCC}`);
      }
      if (packetType === 0) {
        // SequenceStart
        isSequenceHeader = true;
        dataOffset = 5;
      } else if (packetType === 1) {
        // CodedFrames (with 3-byte signed CTS)
        if (payload.byteLength < 8) return;
        ctsMs = readInt24(payload, 5);
        dataOffset = 8;
      } else if (packetType === 3) {
        // CodedFramesX (CTS = 0)
        ctsMs = 0;
        dataOffset = 5;
      } else {
        return;
      }
    } else {
      const frameType = (b0 >> 4) & 0x0f;
      const codecId = b0 & 0x0f;
      if (codecId !== 12) {
        throw new Error(`Unsupported FLV video CodecID: ${codecId}`);
      }
      if (payload.byteLength < 5) return;
      isKeyframe = frameType === 1;
      const packetType = payload[1];
      if (packetType === 0) {
        isSequenceHeader = true;
        dataOffset = 5;
      } else if (packetType === 1) {
        ctsMs = readInt24(payload, 2);
        dataOffset = 5;
      } else {
        return;
      }
    }

    const body = payload.subarray(dataOffset);
    if (isSequenceHeader) {
      const hvcCBytes = sanitizeHvcC(body.slice());
      const parsedHvcC = parseHvcC(hvcCBytes);
      let codec = `hvc1.${parsedHvcC.generalProfileIdc}.6.L${parsedHvcC.generalLevelIdc}.B0`;
      let width = this.meta.width;
      let height = this.meta.height;

      const sps = parsedHvcC.paramSets.find((ps) => ps.byteLength > 0 && ((ps[0] >> 1) & 0x3f) === 33);
      if (sps) {
        try {
          const parsedSps = parseHevcSps(sps);
          codec = parsedSps.codec;
          if (width === 0) width = parsedSps.width;
          if (height === 0) height = parsedSps.height;
        } catch {
          // Keep metadata fallback
        }
      }

      this.videoTrackMeta = {
        id: 1,
        codec,
        codecTag: 'hvc1',
        width,
        height,
        timescale: 1000,
        durationSec: this.meta.durationSec,
        fps: this.meta.fps,
        hvcCBytes,
        parsedHvcC,
      };
      return;
    }

    if (body.byteLength === 0) return;

    const dtsUs = dtsMs * 1000;
    const ptsUs = Math.max(0, (dtsMs + ctsMs) * 1000);
    const defaultDurUs = Math.round(1_000_000 / (this.meta.fps || 30));

    if (isKeyframe) {
      this.observedKeyframes.push({ timeSec: ptsUs / 1_000_000, offset: tagFileOffset });
    }

    this.pendingVideoSamples.push({
      data: new Uint8Array(body),
      isKeyframe,
      ptsUs,
      dtsUs,
      durationUs: defaultDurUs,
    });
  }

  private handleAudioTag(payload: Uint8Array, dtsMs: number): void {
    if (payload.byteLength < 2) return;
    const b0 = payload[0];
    const soundFormat = (b0 >> 4) & 0x0f;

    if (soundFormat === 10) {
      // AAC
      const packetType = payload[1];
      if (packetType === 0) {
        const asc = payload.slice(2);
        const { sampleRate, channelCount } = parseAudioSpecificConfig(asc);
        this.audioTrackMeta = {
          id: 2,
          codec: 'mp4a.40.2',
          sampleRate,
          channelCount,
          timescale: 1000,
          durationSec: this.meta.durationSec,
          description: asc,
        };
      } else if (packetType === 1 && payload.byteLength > 2) {
        const sr = this.audioTrackMeta?.sampleRate ?? 44100;
        this.pendingAudioSamples.push({
          data: payload.slice(2),
          isKeyframe: true,
          ptsUs: dtsMs * 1000,
          durationUs: Math.round((1024 / sr) * 1_000_000),
        });
      }
    } else if (soundFormat === 2 && payload.byteLength > 1) {
      // MP3
      if (!this.audioTrackMeta) {
        this.audioTrackMeta = {
          id: 2,
          codec: 'mp3',
          sampleRate: 44100,
          channelCount: 2,
          timescale: 1000,
          durationSec: this.meta.durationSec,
        };
      }
      this.pendingAudioSamples.push({
        data: payload.slice(1),
        isKeyframe: true,
        ptsUs: dtsMs * 1000,
        durationUs: 26122,
      });
    }
  }

  private flushPendingIfReady(): void {
    // Wait until video SequenceStart AND at least one video frame (so any adjacent audio SequenceStart is also parsed)
    if (!this.readyFired) {
      if (!this.videoTrackMeta || this.pendingVideoSamples.length === 0) {
        return;
      }
      this.readyFired = true;
      this.callbacks.onReady({
        container: 'flv',
        videoTrack: this.videoTrackMeta,
        audioTrack: this.audioTrackMeta,
        durationSec: this.meta.durationSec,
      });
    }

    if (this.pendingVideoSamples.length > 0) {
      const batch = this.pendingVideoSamples;
      this.pendingVideoSamples = [];
      this.callbacks.onVideoSamples(batch);
    }
    if (this.pendingAudioSamples.length > 0) {
      const batch = this.pendingAudioSamples;
      this.pendingAudioSamples = [];
      this.callbacks.onAudioSamples(batch);
    }
  }

  flush(): void {
    if (!this.readyFired && this.videoTrackMeta) {
      this.readyFired = true;
      this.callbacks.onReady({
        container: 'flv',
        videoTrack: this.videoTrackMeta,
        audioTrack: this.audioTrackMeta,
        durationSec: this.meta.durationSec,
      });
    }
    this.flushPendingIfReady();
  }

  seek(timeSec: number): { offset: number; time: number } | null {
    const list = this.meta.keyframes.length > 0 ? this.meta.keyframes : this.observedKeyframes;
    if (list.length === 0) return null;

    let chosen = list[0];
    for (const kf of list) {
      if (kf.timeSec <= timeSec) {
        chosen = kf;
      } else {
        break;
      }
    }

    this.buffer = new Uint8Array(0);
    this.bufferFileOffset = chosen.offset;
    this.pendingVideoSamples = [];
    this.pendingAudioSamples = [];
    return { offset: chosen.offset, time: chosen.timeSec };
  }

  destroy(): void {
    this.destroyed = true;
    this.buffer = new Uint8Array(0);
    this.pendingVideoSamples = [];
    this.pendingAudioSamples = [];
  }
}
