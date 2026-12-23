import type { ActiveDecoderKind } from '../../shared/types';
import {
  buildWebCodecsConfigCandidates,
  stripParamSetsFromHvccSample,
} from '../demuxer/hevc-nal-converter';
import type {
  DemuxedVideoSample,
  HevcDecoderCallbacks,
  HevcVideoDecoderAdapter,
  HevcVideoTrackMeta,
} from './types';

export class WebCodecsHevcDecoder implements HevcVideoDecoderAdapter {
  private decoder: VideoDecoder | null = null;
  private selectedConfig: VideoDecoderConfig | null = null;
  private callbacks: HevcDecoderCallbacks | null = null;
  private _activeKind: ActiveDecoderKind = 'webcodecs-hw';
  private closed = false;
  private sampleDurationMap = new Map<number, number>();
  private nalLengthSize = 4;
  private stripInBandParamSets = false;

  get activeKind(): ActiveDecoderKind {
    return this._activeKind;
  }

  static isAvailable(): boolean {
    return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
  }

  async init(track: HevcVideoTrackMeta, callbacks: HevcDecoderCallbacks): Promise<void> {
    if (!WebCodecsHevcDecoder.isAvailable()) {
      throw new Error('WebCodecs VideoDecoder is not supported in this browser');
    }

    this.callbacks = callbacks;
    this.closed = false;
    this.nalLengthSize = track.parsedHvcC.nalLengthSize;

    const candidates = buildWebCodecsConfigCandidates(
      {
        codec: track.codec,
        codedWidth: track.width,
        codedHeight: track.height,
      },
      track.hvcCBytes,
    );

    let chosen: VideoDecoderConfig | null = null;
    for (const cfg of candidates) {
      try {
        const res = await VideoDecoder.isConfigSupported(cfg);
        if (res.supported && res.config) {
          chosen = res.config;
          this._activeKind =
            cfg.hardwareAcceleration === 'prefer-hardware' ? 'webcodecs-hw' : 'webcodecs-sw';
          break;
        }
      } catch {
        // Try next candidate
      }
    }

    if (!chosen) {
      throw new Error(`No supported WebCodecs HEVC config for ${track.codec}`);
    }

    this.selectedConfig = chosen;
    this.stripInBandParamSets =
      chosen.codec.startsWith('hvc1.') && Boolean(chosen.description);
    this.createDecoderInstance();
  }

  private createDecoderInstance(): void {
    if (!this.selectedConfig || !this.callbacks) {
      throw new Error('WebCodecsHevcDecoder not initialized');
    }
    const callbacks = this.callbacks;

    this.decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        if (this.closed) {
          frame.close();
          return;
        }
        const ptsUs = frame.timestamp;
        const durationUs =
          frame.duration ?? this.sampleDurationMap.get(ptsUs) ?? 33333;
        this.sampleDurationMap.delete(ptsUs);
        callbacks.onFrame({
          kind: 'webcodecs',
          frame,
          ptsUs,
          durationUs,
          close: () => frame.close(),
        });
      },
      error: (err: DOMException) => {
        if (!this.closed) {
          callbacks.onError(new Error(`WebCodecs decode error: ${err.message || err.name}`));
        }
      },
    });

    this.decoder.configure(this.selectedConfig);
  }

  decode(sample: DemuxedVideoSample): void {
    if (this.closed || !this.decoder || this.decoder.state === 'closed') {
      return;
    }
    if (this.sampleDurationMap.size > 256) {
      // Prevent unbounded growth if frames are dropped internally
      const firstKey = this.sampleDurationMap.keys().next().value;
      if (firstKey !== undefined) {
        this.sampleDurationMap.delete(firstKey);
      }
    }
    this.sampleDurationMap.set(sample.ptsUs, sample.durationUs);

    const sampleData =
      this.stripInBandParamSets && sample.isKeyframe
        ? stripParamSetsFromHvccSample(sample.data, this.nalLengthSize)
        : sample.data;

    const chunk = new EncodedVideoChunk({
      type: sample.isKeyframe ? 'key' : 'delta',
      timestamp: sample.ptsUs,
      duration: sample.durationUs,
      data: sampleData,
    });
    this.decoder.decode(chunk);
  }

  async flush(): Promise<void> {
    if (this.decoder && this.decoder.state === 'configured') {
      await this.decoder.flush();
    }
  }

  async reset(): Promise<void> {
    this.sampleDurationMap.clear();
    if (!this.decoder || !this.selectedConfig) return;
    if (this.decoder.state === 'configured') {
      this.decoder.reset();
      this.decoder.configure(this.selectedConfig);
    } else if (this.decoder.state === 'closed') {
      this.createDecoderInstance();
    }
  }

  getQueueSize(): number {
    return this.decoder?.decodeQueueSize ?? 0;
  }

  close(): void {
    this.closed = true;
    this.sampleDurationMap.clear();
    if (this.decoder && this.decoder.state !== 'closed') {
      try {
        this.decoder.close();
      } catch {
        // Ignore close errors
      }
    }
    this.decoder = null;
  }
}
