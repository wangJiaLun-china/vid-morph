import type { ActiveDecoderKind, DecoderPreference } from '../../shared/types';
import type {
  DecodedVideoFrame,
  DemuxedVideoSample,
  HevcDecoderCallbacks,
  HevcVideoDecoderAdapter,
  HevcVideoTrackMeta,
} from './types';
import { WasmHevcDecoder } from './wasm-decoder';
import { WebCodecsHevcDecoder } from './webcodecs-decoder';

export interface OrchestratorCallbacks extends HevcDecoderCallbacks {
  onDecoderChanged: (kind: ActiveDecoderKind, reason?: string) => void;
}

/**
 * Coordinates L1 (WebCodecs) -> L2 (WASM Worker) decoding with automatic GOP-replay hot fallback.
 */
export class DecoderOrchestrator {
  private track: HevcVideoTrackMeta | null = null;
  private preference: DecoderPreference;
  private callbacks: OrchestratorCallbacks | null = null;
  private activeAdapter: HevcVideoDecoderAdapter | null = null;
  private gopBuffer: DemuxedVideoSample[] = [];
  private pendingFallbackSamples: DemuxedVideoSample[] = [];
  private fallbackInProgress = false;
  private closed = false;
  private lastEmittedPtsUs = -1;

  constructor(preference: DecoderPreference = 'auto') {
    this.preference = preference;
  }

  get activeKind(): ActiveDecoderKind {
    return this.activeAdapter?.activeKind ?? 'wasm';
  }

  isFallbackInProgress(): boolean {
    return this.fallbackInProgress;
  }

  async init(track: HevcVideoTrackMeta, callbacks: OrchestratorCallbacks): Promise<void> {
    this.track = track;
    this.callbacks = callbacks;
    this.closed = false;
    this.gopBuffer = [];
    this.lastEmittedPtsUs = -1;

    await this.initializePreferredAdapter();
  }

  private async initializePreferredAdapter(): Promise<void> {
    if (!this.track || !this.callbacks) return;

    if (this.preference === 'wasm') {
      await this.activateWasm('Configured WASM mode');
      return;
    }

    if (WebCodecsHevcDecoder.isAvailable()) {
      const wc = new WebCodecsHevcDecoder();
      try {
        await wc.init(this.track, {
          onFrame: (frame) => this.handleFrameOutput(frame),
          onError: (err) => this.handleAdapterError(err),
        });
        this.activeAdapter = wc;
        this.callbacks.onDecoderChanged(wc.activeKind);
        return;
      } catch (err) {
        wc.close();
        if (this.preference === 'webcodecs') {
          throw err;
        }
        await this.activateWasm(
          `WebCodecs unavailable (${err instanceof Error ? err.message : String(err)})`,
        );
        return;
      }
    }

    if (this.preference === 'webcodecs') {
      throw new Error('WebCodecs VideoDecoder is unavailable in this environment');
    }
    await this.activateWasm('WebCodecs unsupported');
  }

  private async activateWasm(reason: string): Promise<void> {
    if (!this.track || !this.callbacks) return;
    const wasm = new WasmHevcDecoder();
    await wasm.init(this.track, {
      onFrame: (frame) => this.handleFrameOutput(frame),
      onError: (err) => {
        if (!this.closed) {
          this.callbacks?.onError(err);
        }
      },
    });
    this.activeAdapter = wasm;
    this.callbacks.onDecoderChanged('wasm', reason);
  }

  private handleFrameOutput(frame: DecodedVideoFrame): void {
    if (this.closed) {
      frame.close();
      return;
    }
    if (frame.ptsUs > this.lastEmittedPtsUs) {
      this.lastEmittedPtsUs = frame.ptsUs;
    }
    this.callbacks?.onFrame(frame);
  }

  private handleAdapterError(err: Error): void {
    if (this.closed) return;

    const canFallback =
      this.preference === 'auto' &&
      this.activeAdapter?.activeKind !== 'wasm' &&
      !this.fallbackInProgress;

    if (!canFallback) {
      this.callbacks?.onError(err);
      return;
    }

    this.fallbackInProgress = true;
    const replaySamples = [...this.gopBuffer];
    this.pendingFallbackSamples = [];
    this.activeAdapter?.close();
    this.activeAdapter = null;

    this.activateWasm(`WebCodecs runtime fallback: ${err.message}`)
      .then(() => {
        if (this.closed || !this.activeAdapter) return;
        for (const s of replaySamples) {
          this.activeAdapter.decode(s);
        }
        const trailing = this.pendingFallbackSamples;
        this.pendingFallbackSamples = [];
        for (const s of trailing) {
          this.activeAdapter.decode(s);
        }
      })
      .catch((fallbackErr) => {
        if (!this.closed) {
          this.callbacks?.onError(
            fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)),
          );
        }
      })
      .finally(() => {
        this.fallbackInProgress = false;
      });
  }

  decode(sample: DemuxedVideoSample): void {
    if (this.closed) return;
    if (this.fallbackInProgress) {
      this.pendingFallbackSamples.push(sample);
      return;
    }
    if (!this.activeAdapter) return;

    // Keep only current GOP samples for potential WebCodecs -> WASM seamless fallback
    if (this.activeAdapter.activeKind !== 'wasm') {
      if (sample.isKeyframe) {
        this.gopBuffer = [sample];
      } else if (this.gopBuffer.length > 0 && this.gopBuffer.length < 300) {
        this.gopBuffer.push(sample);
      }
    } else {
      this.gopBuffer = [];
    }

    this.activeAdapter.decode(sample);
  }

  async setPreference(nextPreference: DecoderPreference): Promise<void> {
    if (!this.track || !this.callbacks) {
      this.preference = nextPreference;
      return;
    }
    if (this.preference === nextPreference && this.activeAdapter !== null) {
      return;
    }
    this.preference = nextPreference;
    this.activeAdapter?.close();
    this.activeAdapter = null;
    this.gopBuffer = [];
    await this.initializePreferredAdapter();
  }

  async flush(): Promise<void> {
    if (this.activeAdapter) {
      await this.activeAdapter.flush();
    }
  }

  async reset(): Promise<void> {
    this.gopBuffer = [];
    this.pendingFallbackSamples = [];
    this.lastEmittedPtsUs = -1;
    if (this.activeAdapter) {
      await this.activeAdapter.reset();
    }
  }

  getQueueSize(): number {
    return this.activeAdapter?.getQueueSize() ?? 0;
  }

  close(): void {
    this.closed = true;
    this.gopBuffer = [];
    this.pendingFallbackSamples = [];
    this.activeAdapter?.close();
    this.activeAdapter = null;
  }
}
