import {
  createFile,
  DataStream,
  Endianness,
  MP4BoxBuffer,
  type ISOFile,
  type Movie,
  type Sample,
  type Track,
} from 'mp4box';
import type { MediaContainerFormat } from '../../shared/types';
import type {
  AudioTrackMeta,
  DemuxedAudioSample,
  DemuxedVideoSample,
  HevcVideoTrackMeta,
} from '../decoders/types';
import { parseHvcC, sanitizeHvcC } from './hevc-nal-converter';
import type { DemuxerCallbacks, DemuxerReadyInfo, HevcDemuxer } from './types';

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function parseAacSpecificConfig(asc: Uint8Array): { sampleRate?: number; channelCount?: number } {
  if (asc.byteLength < 2) return {};
  const freqIdx = ((asc[0] & 0x07) << 1) | ((asc[1] & 0x80) >> 7);
  const channelCfg = (asc[1] >> 3) & 0x0f;
  return {
    sampleRate: AAC_SAMPLE_RATES[freqIdx],
    channelCount: channelCfg > 0 ? channelCfg : undefined,
  };
}

export type { DemuxerReadyInfo };
export type Mp4DemuxerCallbacks = DemuxerCallbacks;

interface BoxWithHvcC {
  type?: string;
  hvcC?: {
    write: (stream: DataStream) => void;
  };
  esds?: {
    esd?: {
      findDescriptor?: (tag: number) => { data?: Uint8Array } | undefined;
      descs?: Array<{
        tag?: number;
        data?: Uint8Array;
        descs?: Array<{ tag?: number; data?: Uint8Array }>;
      }>;
    };
  };
}

export class Mp4HevcDemuxer implements HevcDemuxer {
  private readonly isoFile: ISOFile<unknown, 'video' | 'audio'>;
  private readonly callbacks: Mp4DemuxerCallbacks;
  private readonly container: MediaContainerFormat;
  private videoTrack: HevcVideoTrackMeta | null = null;
  private audioTrack: AudioTrackMeta | null = null;
  private destroyed = false;

  constructor(callbacks: Mp4DemuxerCallbacks, container: MediaContainerFormat = 'mp4') {
    this.callbacks = callbacks;
    this.container = container;
    // iPhone/Android MP4 often uses brand mp42 with QuickTime udta boxes such as ©xyz.
    // MP4Box rejects those fourCCs unless allowInvalidBoxTypes is set, which discards moov.
    this.isoFile = createFile(false, undefined, {
      allowInvalidBoxTypes: true,
    }) as ISOFile<unknown, 'video' | 'audio'>;

    this.isoFile.onError = (mod, msg) => {
      if (!this.destroyed) {
        this.callbacks.onError(new Error(`MP4Box [${mod}]: ${msg}`));
      }
    };

    this.isoFile.onReady = (info: Movie) => {
      if (this.destroyed) return;
      try {
        this.handleMovieReady(info);
      } catch (err) {
        this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
      }
    };

    this.isoFile.onSamples = (trackId, user, samples: Sample[]) => {
      if (this.destroyed) return;
      if (user === 'video' && this.videoTrack && trackId === this.videoTrack.id) {
        const mapped: DemuxedVideoSample[] = [];
        for (const s of samples) {
          if (!s.data || s.data.byteLength === 0) continue;
          const pts = s.pts ?? s.cts;
          const ptsUs = Math.round((pts / s.timescale) * 1_000_000);
          const dtsUs = Math.round((s.dts / s.timescale) * 1_000_000);
          const durationUs = Math.max(1, Math.round((s.duration / s.timescale) * 1_000_000));
          mapped.push({
            data: new Uint8Array(s.data),
            isKeyframe: s.is_sync,
            ptsUs,
            dtsUs,
            durationUs,
          });
        }
        if (mapped.length > 0) {
          this.callbacks.onVideoSamples(mapped);
        }
        const lastSample = samples[samples.length - 1];
        if (lastSample) {
          this.isoFile.releaseUsedSamples(trackId, lastSample.number);
        }
      } else if (user === 'audio' && this.audioTrack && trackId === this.audioTrack.id) {
        const mapped: DemuxedAudioSample[] = [];
        for (const s of samples) {
          if (!s.data || s.data.byteLength === 0) continue;
          const pts = s.pts ?? s.cts;
          const ptsUs = Math.round((pts / s.timescale) * 1_000_000);
          const durationUs = Math.max(1, Math.round((s.duration / s.timescale) * 1_000_000));
          mapped.push({
            data: new Uint8Array(s.data),
            isKeyframe: s.is_sync,
            ptsUs,
            durationUs,
          });
        }
        if (mapped.length > 0) {
          this.callbacks.onAudioSamples(mapped);
        }
        const lastSample = samples[samples.length - 1];
        if (lastSample) {
          this.isoFile.releaseUsedSamples(trackId, lastSample.number);
        }
      }
    };
  }

  private extractHvcCBytes(trackId: number): {
    hvcCBytes: Uint8Array;
    entryFourCC: 'hvc1' | 'hev1';
  } {
    const traks = this.isoFile.moov?.traks ?? [];
    for (const trak of traks) {
      if (trak.tkhd?.track_id !== trackId) continue;
      const entries = trak.mdia?.minf?.stbl?.stsd?.entries ?? [];
      for (const rawEntry of entries) {
        const entry = rawEntry as unknown as BoxWithHvcC;
        if (entry.hvcC && typeof entry.hvcC.write === 'function') {
          const ds = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
          entry.hvcC.write(ds);
          const fullBoxBytes = new Uint8Array(ds.buffer, 0, ds.byteLength);
          // Strip 8-byte ISO BMFF box header (size + 'hvcC')
          if (fullBoxBytes.byteLength <= 8) {
            throw new Error('Serialized hvcC box too small');
          }
          const hvcCBytes = fullBoxBytes.slice(8);
          if (hvcCBytes[0] !== 1) {
            throw new Error(`Unexpected hvcC configurationVersion=${hvcCBytes[0]}`);
          }
          const entryFourCC: 'hvc1' | 'hev1' = entry.type === 'hev1' ? 'hev1' : 'hvc1';
          return { hvcCBytes, entryFourCC };
        }
      }
    }
    throw new Error(`Could not find hvcC box for track ${trackId}`);
  }

  private extractAudioSpecificConfig(trackId: number): Uint8Array | undefined {
    const traks = this.isoFile.moov?.traks ?? [];
    for (const trak of traks) {
      if (trak.tkhd?.track_id !== trackId) continue;
      const entries = trak.mdia?.minf?.stbl?.stsd?.entries ?? [];
      for (const rawEntry of entries) {
        const entry = rawEntry as unknown as BoxWithHvcC;
        const esd = entry.esds?.esd;
        if (!esd) continue;
        // Tag 0x05 is DecoderSpecificInfo
        if (typeof esd.findDescriptor === 'function') {
          const dsi = esd.findDescriptor(0x05);
          if (dsi?.data && dsi.data.byteLength > 0) {
            return new Uint8Array(dsi.data);
          }
        }
        // Fallback manual walk of descriptors: ES_Descriptor -> DecoderConfigDescriptor (0x04) -> DecoderSpecificInfo (0x05)
        for (const d of esd.descs ?? []) {
          if (d.tag === 0x05 && d.data) return new Uint8Array(d.data);
          for (const sub of d.descs ?? []) {
            if (sub.tag === 0x05 && sub.data) return new Uint8Array(sub.data);
          }
        }
      }
    }
    return undefined;
  }

  private handleMovieReady(info: Movie): void {
    const hevcRaw = info.videoTracks.find(
      (t: Track) => t.codec.startsWith('hvc1') || t.codec.startsWith('hev1'),
    );
    if (!hevcRaw) {
      throw new Error('No H.265/HEVC video track found in container');
    }

    const { hvcCBytes: rawHvcCBytes, entryFourCC } = this.extractHvcCBytes(hevcRaw.id);
    const hvcCBytes = sanitizeHvcC(rawHvcCBytes);
    const parsedHvcC = parseHvcC(hvcCBytes);
    const durationSec =
      hevcRaw.timescale > 0
        ? hevcRaw.duration / hevcRaw.timescale
        : info.timescale > 0
          ? info.duration / info.timescale
          : 0;
    const fps =
      durationSec > 0 && hevcRaw.nb_samples > 0
        ? Math.round((hevcRaw.nb_samples / durationSec) * 100) / 100
        : 30;

    const width = hevcRaw.video?.width || hevcRaw.track_width || 0;
    const height = hevcRaw.video?.height || hevcRaw.track_height || 0;
    let rotation: 0 | 90 | 180 | 270 = 0;
    if (hevcRaw.matrix && hevcRaw.matrix.length >= 4) {
      const a = hevcRaw.matrix[0];
      const b = hevcRaw.matrix[1];
      if (a !== 0 || b !== 0) {
        const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
        const norm = ((deg % 360) + 360) % 360;
        if (norm === 90 || norm === 180 || norm === 270) {
          rotation = norm;
        }
      }
    }

    this.videoTrack = {
      id: hevcRaw.id,
      codec: hevcRaw.codec,
      codecTag: hevcRaw.codec.startsWith('hev1') ? 'hev1' : entryFourCC,
      width,
      height,
      rotation,
      timescale: hevcRaw.timescale,
      durationSec,
      fps,
      hvcCBytes,
      parsedHvcC,
    };

    const audioRaw = info.audioTracks[0];
    if (audioRaw && audioRaw.audio) {
      const description = this.extractAudioSpecificConfig(audioRaw.id);
      const parsedAac =
        description && audioRaw.codec.startsWith('mp4a.40')
          ? parseAacSpecificConfig(description)
          : {};
      this.audioTrack = {
        id: audioRaw.id,
        codec: audioRaw.codec,
        sampleRate: parsedAac.sampleRate ?? audioRaw.audio.sample_rate,
        channelCount: parsedAac.channelCount ?? audioRaw.audio.channel_count,
        timescale: audioRaw.timescale,
        durationSec:
          audioRaw.timescale > 0 ? audioRaw.duration / audioRaw.timescale : durationSec,
        description,
      };
      this.isoFile.setExtractionOptions(audioRaw.id, 'audio', { nbSamples: 32 });
    }

    this.isoFile.setExtractionOptions(hevcRaw.id, 'video', { nbSamples: 16 });
    this.isoFile.start();

    this.callbacks.onReady({
      container: this.container,
      videoTrack: this.videoTrack,
      audioTrack: this.audioTrack,
      durationSec,
    });
  }

  /**
   * Append a chunk of MP4/MOV bytes starting at `fileStart`.
   * Returns the next byte offset MP4Box expects (useful for moov-at-end jumps).
   */
  appendBuffer(chunk: Uint8Array, fileStart: number): number | undefined {
    if (this.destroyed || chunk.byteLength === 0) return undefined;
    const copy = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    const mp4Buf = MP4BoxBuffer.fromArrayBuffer(copy, fileStart);
    return this.isoFile.appendBuffer(mp4Buf);
  }

  flush(): void {
    if (!this.destroyed) {
      this.isoFile.flush();
    }
  }

  seek(timeSec: number): { offset: number; time: number } {
    return this.isoFile.seek(Math.max(0, timeSec), true);
  }

  getVideoTrack(): HevcVideoTrackMeta | null {
    return this.videoTrack;
  }

  getAudioTrack(): AudioTrackMeta | null {
    return this.audioTrack;
  }

  destroy(): void {
    this.destroyed = true;
    try {
      this.isoFile.stop();
    } catch {
      // Ignore stop error
    }
  }
}
