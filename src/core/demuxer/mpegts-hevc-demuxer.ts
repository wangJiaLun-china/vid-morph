import type { MediaContainerFormat } from '../../shared/types';
import type {
  AudioTrackMeta,
  DemuxedAudioSample,
  HevcVideoTrackMeta,
} from '../decoders/types';
import {
  buildHvcCFromParamSets,
  convertAnnexBToHvcc,
  getHevcNalType,
  isHevcKeyframeNalu,
  parseHvcC,
  splitAnnexBNalus,
} from './hevc-nal-converter';
import type { DemuxerCallbacks, HevcDemuxer } from './types';

const TS_PACKET_SIZE = 188;
const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function parsePesTimestamp(buf: Uint8Array, offset: number): number {
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  const b4 = buf[offset + 4];
  const p32_30 = (b0 >> 1) & 0x07;
  const p29_15 = ((b1 << 7) | (b2 >> 1)) & 0x7fff;
  const p14_0 = ((b3 << 7) | (b4 >> 1)) & 0x7fff;
  return p32_30 * 1073741824 + p29_15 * 32768 + p14_0;
}

interface PendingVideoEntry {
  data: Uint8Array;
  isKeyframe: boolean;
  ptsUs: number;
  dtsUs: number;
  durationUs: number;
}

export class MpegTsHevcDemuxer implements HevcDemuxer {
  private readonly callbacks: DemuxerCallbacks;
  private readonly container: MediaContainerFormat;

  private buffer = new Uint8Array(0);
  private bufferFileOffset = 0;
  private destroyed = false;

  private pmtPids = new Set<number>();
  private videoPid: number | null = null;
  private audioPid: number | null = null;
  private audioStreamType = 0;

  private videoPesChunks: Uint8Array[] = [];
  private videoPesStartOffset = 0;
  private audioPesChunks: Uint8Array[] = [];

  private vpsList: Uint8Array[] = [];
  private spsList: Uint8Array[] = [];
  private ppsList: Uint8Array[] = [];

  private basePts90k: number | null = null;
  private lastVideoPtsUs = 0;
  private estimatedVideoDurUs = 33333;

  private videoTrackMeta: HevcVideoTrackMeta | null = null;
  private audioTrackMeta: AudioTrackMeta | null = null;
  private readyFired = false;

  private pendingVideo: PendingVideoEntry[] = [];
  private pendingAudio: DemuxedAudioSample[] = [];
  private aacBuffer = new Uint8Array(0);
  private aacNextPtsUs: number | null = null;

  private keyframes: Array<{ timeSec: number; offset: number }> = [];
  private totalBytesSeen = 0;

  constructor(callbacks: DemuxerCallbacks, container: MediaContainerFormat = 'ts') {
    this.callbacks = callbacks;
    this.container = container;
  }

  appendBuffer(chunk: Uint8Array, fileStart: number): number | undefined {
    if (this.destroyed || chunk.byteLength === 0) return undefined;

    this.totalBytesSeen = Math.max(this.totalBytesSeen, fileStart + chunk.byteLength);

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
      this.parsePackets();
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    }
    return undefined;
  }

  private parsePackets(): void {
    let cursor = 0;

    while (cursor + TS_PACKET_SIZE <= this.buffer.byteLength && !this.destroyed) {
      if (this.buffer[cursor] !== 0x47) {
        cursor++;
        continue;
      }

      const pkt = this.buffer.subarray(cursor, cursor + TS_PACKET_SIZE);
      const pktFileOffset = this.bufferFileOffset + cursor;
      cursor += TS_PACKET_SIZE;

      const pusi = (pkt[1] & 0x40) !== 0;
      const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
      const afc = (pkt[3] >> 4) & 0x03;

      if (afc === 0 || afc === 2) continue;

      let payloadOff = 4;
      if (afc === 3) {
        const afLen = pkt[4];
        payloadOff = 5 + afLen;
      }
      if (payloadOff >= TS_PACKET_SIZE) continue;

      const payload = pkt.subarray(payloadOff);

      if (pid === 0) {
        if (pusi) this.parsePat(payload);
      } else if (this.pmtPids.has(pid)) {
        if (pusi) this.parsePmt(payload);
      } else if (this.videoPid !== null && pid === this.videoPid) {
        if (pusi) {
          this.finalizeVideoPes();
          this.videoPesStartOffset = pktFileOffset;
        }
        if (this.videoPesChunks.length > 0 || pusi) {
          this.videoPesChunks.push(payload.slice());
        }
      } else if (this.audioPid !== null && pid === this.audioPid) {
        if (pusi) {
          this.finalizeAudioPes();
        }
        if (this.audioPesChunks.length > 0 || pusi) {
          this.audioPesChunks.push(payload.slice());
        }
      }
    }

    if (cursor > 0) {
      this.buffer = this.buffer.slice(cursor);
      this.bufferFileOffset += cursor;
    }
  }

  private parsePat(payload: Uint8Array): void {
    if (payload.byteLength < 1) return;
    const pointer = payload[0];
    const tbl = 1 + pointer;
    if (tbl + 8 > payload.byteLength || payload[tbl] !== 0x00) return;
    const secLen = ((payload[tbl + 1] & 0x0f) << 8) | payload[tbl + 2];
    const end = Math.min(tbl + 3 + secLen - 4, payload.byteLength);
    for (let p = tbl + 8; p + 4 <= end; p += 4) {
      const progNum = (payload[p] << 8) | payload[p + 1];
      const pmtPid = ((payload[p + 2] & 0x1f) << 8) | payload[p + 3];
      if (progNum !== 0) {
        this.pmtPids.add(pmtPid);
      }
    }
  }

  private parsePmt(payload: Uint8Array): void {
    if (payload.byteLength < 1) return;
    const pointer = payload[0];
    const tbl = 1 + pointer;
    if (tbl + 12 > payload.byteLength || payload[tbl] !== 0x02) return;
    const secLen = ((payload[tbl + 1] & 0x0f) << 8) | payload[tbl + 2];
    const end = Math.min(tbl + 3 + secLen - 4, payload.byteLength);
    const progInfoLen = ((payload[tbl + 10] & 0x0f) << 8) | payload[tbl + 11];
    let p = tbl + 12 + progInfoLen;

    while (p + 5 <= end) {
      const streamType = payload[p];
      const esPid = ((payload[p + 1] & 0x1f) << 8) | payload[p + 2];
      const esInfoLen = ((payload[p + 3] & 0x0f) << 8) | payload[p + 4];
      if (streamType === 0x24 && this.videoPid === null) {
        this.videoPid = esPid;
      } else if (
        (streamType === 0x0f || streamType === 0x03 || streamType === 0x04) &&
        this.audioPid === null
      ) {
        this.audioPid = esPid;
        this.audioStreamType = streamType;
      }
      p += 5 + esInfoLen;
    }
  }

  private concatChunks(chunks: Uint8Array[]): Uint8Array {
    if (chunks.length === 1) return chunks[0];
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }

  private toUs(ts90k: number): number {
    if (this.basePts90k === null) {
      this.basePts90k = ts90k;
    }
    let delta = ts90k - this.basePts90k;
    if (delta < -0x100000000) {
      delta += 0x200000000; // 33-bit wraparound
    }
    return Math.max(0, Math.round((delta / 90000) * 1_000_000));
  }

  private parsePesHeader(pes: Uint8Array): {
    pts90k: number | null;
    dts90k: number | null;
    body: Uint8Array;
  } | null {
    if (pes.byteLength < 9 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) {
      return null;
    }
    const ptsDtsFlags = (pes[7] >> 6) & 0x03;
    const headerDataLen = pes[8];
    const bodyStart = 9 + headerDataLen;
    if (bodyStart > pes.byteLength) return null;

    let pts90k: number | null = null;
    let dts90k: number | null = null;
    if (ptsDtsFlags >= 2 && pes.byteLength >= 14) {
      pts90k = parsePesTimestamp(pes, 9);
      if (ptsDtsFlags === 3 && pes.byteLength >= 19) {
        dts90k = parsePesTimestamp(pes, 14);
      }
    }
    return { pts90k, dts90k, body: pes.subarray(bodyStart) };
  }

  private finalizeVideoPes(): void {
    if (this.videoPesChunks.length === 0) return;
    const pes = this.concatChunks(this.videoPesChunks);
    this.videoPesChunks = [];

    const parsed = this.parsePesHeader(pes);
    if (!parsed || parsed.body.byteLength === 0) return;

    const nalus = splitAnnexBNalus(parsed.body);
    if (nalus.length === 0) return;

    let isKeyframe = false;
    for (const n of nalus) {
      if (n.byteLength === 0) continue;
      const nalType = getHevcNalType(n[0]);
      if (nalType === 32 && this.vpsList.length === 0) this.vpsList.push(n.slice());
      else if (nalType === 33 && this.spsList.length === 0) this.spsList.push(n.slice());
      else if (nalType === 34 && this.ppsList.length === 0) this.ppsList.push(n.slice());
      if (isHevcKeyframeNalu(nalType)) {
        isKeyframe = true;
      }
    }

    if (!this.videoTrackMeta && this.spsList.length > 0 && this.ppsList.length > 0) {
      const built = buildHvcCFromParamSets(this.vpsList, this.spsList, this.ppsList);
      this.videoTrackMeta = {
        id: this.videoPid ?? 1,
        codec: built.codec,
        codecTag: 'hvc1',
        width: built.width,
        height: built.height,
        timescale: 90000,
        durationSec: 0,
        fps: 30,
        hvcCBytes: built.hvcCBytes,
        parsedHvcC: parseHvcC(built.hvcCBytes),
      };
    }

    const hvccData = convertAnnexBToHvcc(nalus);
    if (hvccData.byteLength === 0) return;

    const ptsUs = parsed.pts90k !== null ? this.toUs(parsed.pts90k) : this.lastVideoPtsUs;
    const dtsUs = parsed.dts90k !== null ? this.toUs(parsed.dts90k) : ptsUs;
    if (ptsUs > this.lastVideoPtsUs) {
      const diff = ptsUs - this.lastVideoPtsUs;
      if (diff > 5000 && diff < 200000) {
        this.estimatedVideoDurUs = diff;
      }
      this.lastVideoPtsUs = ptsUs;
    }

    if (isKeyframe) {
      this.keyframes.push({
        timeSec: ptsUs / 1_000_000,
        offset: this.videoPesStartOffset,
      });
    }

    this.pendingVideo.push({
      data: hvccData,
      isKeyframe,
      ptsUs,
      dtsUs,
      durationUs: this.estimatedVideoDurUs,
    });

    this.tryEmitReadyAndFlush();
  }

  private finalizeAudioPes(): void {
    if (this.audioPesChunks.length === 0) return;
    const pes = this.concatChunks(this.audioPesChunks);
    this.audioPesChunks = [];

    const parsed = this.parsePesHeader(pes);
    if (!parsed || parsed.body.byteLength === 0) return;

    const pesPtsUs = parsed.pts90k !== null ? this.toUs(parsed.pts90k) : this.aacNextPtsUs ?? 0;

    if (this.audioStreamType === 0x0f) {
      // ADTS AAC
      const combined = new Uint8Array(this.aacBuffer.byteLength + parsed.body.byteLength);
      combined.set(this.aacBuffer, 0);
      combined.set(parsed.body, this.aacBuffer.byteLength);

      let cursor = 0;
      let frameTimeUs = pesPtsUs;

      while (cursor + 7 <= combined.byteLength) {
        if (combined[cursor] !== 0xff || (combined[cursor + 1] & 0xf0) !== 0xf0) {
          cursor++;
          continue;
        }
        const protectionAbsent = (combined[cursor + 1] & 0x01) !== 0;
        const headerSize = protectionAbsent ? 7 : 9;
        const frameLen =
          ((combined[cursor + 3] & 0x03) << 11) |
          (combined[cursor + 4] << 3) |
          ((combined[cursor + 5] & 0xe0) >> 5);

        if (frameLen < headerSize || cursor + frameLen > combined.byteLength) {
          break;
        }

        const profilePlus1 = ((combined[cursor + 2] >> 6) & 0x03) + 1;
        const freqIdx = (combined[cursor + 2] >> 2) & 0x0f;
        const channelCfg =
          ((combined[cursor + 2] & 0x01) << 2) | ((combined[cursor + 3] >> 6) & 0x03);
        const sampleRate = ADTS_SAMPLE_RATES[freqIdx] ?? 44100;
        const channelCount = channelCfg > 0 ? channelCfg : 2;

        if (!this.audioTrackMeta) {
          const asc = new Uint8Array([
            ((profilePlus1 << 3) | (freqIdx >> 1)) & 0xff,
            (((freqIdx & 0x01) << 7) | (channelCfg << 3)) & 0xff,
          ]);
          this.audioTrackMeta = {
            id: this.audioPid ?? 2,
            codec: 'mp4a.40.2',
            sampleRate,
            channelCount,
            timescale: 90000,
            durationSec: 0,
            description: asc,
          };
        }

        const rawAac = combined.slice(cursor + headerSize, cursor + frameLen);
        const durUs = Math.round((1024 / sampleRate) * 1_000_000);
        this.pendingAudio.push({
          data: rawAac,
          isKeyframe: true,
          ptsUs: frameTimeUs,
          durationUs: durUs,
        });
        frameTimeUs += durUs;
        cursor += frameLen;
      }

      this.aacBuffer = combined.slice(cursor);
      this.aacNextPtsUs = frameTimeUs;
    } else {
      // MPEG audio (MP3)
      if (!this.audioTrackMeta) {
        this.audioTrackMeta = {
          id: this.audioPid ?? 2,
          codec: 'mp3',
          sampleRate: 44100,
          channelCount: 2,
          timescale: 90000,
          durationSec: 0,
        };
      }
      this.pendingAudio.push({
        data: parsed.body.slice(),
        isKeyframe: true,
        ptsUs: pesPtsUs,
        durationUs: 26122,
      });
    }

    this.tryEmitReadyAndFlush();
  }

  private tryEmitReadyAndFlush(): void {
    if (!this.readyFired) {
      if (!this.videoTrackMeta) return;
      // If an audio PID exists, wait until either audio metadata is parsed or >= 24 video frames have queued
      if (this.audioPid !== null && !this.audioTrackMeta && this.pendingVideo.length < 24) {
        return;
      }
      this.readyFired = true;
      this.callbacks.onReady({
        container: this.container,
        videoTrack: this.videoTrackMeta,
        audioTrack: this.audioTrackMeta,
        durationSec: 0,
      });
    }

    if (this.pendingVideo.length > 0) {
      const batch = this.pendingVideo;
      this.pendingVideo = [];
      this.callbacks.onVideoSamples(batch);
    }
    if (this.pendingAudio.length > 0) {
      const batch = this.pendingAudio;
      this.pendingAudio = [];
      this.callbacks.onAudioSamples(batch);
    }
  }

  /**
   * Flush trailing PES packets at an HLS segment boundary while preserving
   * `basePts90k` and `readyFired` across consecutive segments.
   */
  flushSegment(): void {
    this.finalizeVideoPes();
    this.finalizeAudioPes();
    this.buffer = new Uint8Array(0);
    this.bufferFileOffset = 0;
  }

  flush(): void {
    this.finalizeVideoPes();
    this.finalizeAudioPes();
    if (!this.readyFired && this.videoTrackMeta) {
      this.readyFired = true;
      this.callbacks.onReady({
        container: this.container,
        videoTrack: this.videoTrackMeta,
        audioTrack: this.audioTrackMeta,
        durationSec: this.lastVideoPtsUs / 1_000_000,
      });
    }
    this.tryEmitReadyAndFlush();
  }

  seek(timeSec: number): { offset: number; time: number } | null {
    if (this.keyframes.length === 0) return null;
    let chosen = this.keyframes[0];
    for (const kf of this.keyframes) {
      if (kf.timeSec <= timeSec) {
        chosen = kf;
      } else {
        break;
      }
    }
    this.buffer = new Uint8Array(0);
    this.bufferFileOffset = chosen.offset;
    this.videoPesChunks = [];
    this.audioPesChunks = [];
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.aacBuffer = new Uint8Array(0);
    return { offset: chosen.offset, time: chosen.timeSec };
  }

  destroy(): void {
    this.destroyed = true;
    this.buffer = new Uint8Array(0);
    this.videoPesChunks = [];
    this.audioPesChunks = [];
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.aacBuffer = new Uint8Array(0);
  }
}
