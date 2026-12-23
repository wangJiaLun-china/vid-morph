import type {
  ActiveDecoderKind,
  DecoderPreference,
  MediaContainerFormat,
} from '../../shared/types';
import { AudioEngine } from '../audio/audio-engine';
import { DecoderOrchestrator } from '../decoders/decoder-orchestrator';
import type {
  AudioTrackMeta,
  DecodedVideoFrame,
  DemuxedAudioSample,
  DemuxedVideoSample,
  HevcVideoTrackMeta,
} from '../decoders/types';
import { FlvHevcDemuxer } from '../demuxer/flv-hevc-demuxer';
import { MkvHevcDemuxer } from '../demuxer/mkv-hevc-demuxer';
import { bootstrapMp4MoovIfNeeded } from '../demuxer/mp4-box-bootstrap';
import { Mp4HevcDemuxer } from '../demuxer/mp4-hevc-demuxer';
import { MpegTsHevcDemuxer } from '../demuxer/mpegts-hevc-demuxer';
import type { DemuxerCallbacks, HevcDemuxer } from '../demuxer/types';
import {
  FileMediaLoader,
  PortBlobLoader,
  RangeHttpLoader,
  type MediaChunk,
  type MediaSourceAdapter,
} from '../loader/media-loader';
import { detectContainerFormat } from '../probe/hevc-probe';
import { VideoFrameRenderer } from '../renderer/webgl-renderer';
import { HlsSession } from './hls-session';

export type PlayerPlaybackState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error';

export interface PlayerTelemetry {
  state: PlayerPlaybackState;
  container: MediaContainerFormat;
  activeDecoder: ActiveDecoderKind;
  codec: string;
  codecTag: 'hvc1' | 'hev1';
  width: number;
  height: number;
  bitDepth: 8 | 10;
  fps: number;
  droppedFrames: number;
  currentTime: number;
  duration: number;
  bufferedEnd: number;
  hasAudio: boolean;
  audioSupported: boolean;
  error?: string;
}

const CHUNK_SIZE = 512 * 1024;
const MAX_VIDEO_FRAME_QUEUE = 16;

export interface PlayerEngineOptions {
  canvas: HTMLCanvasElement;
  decoderPreference?: DecoderPreference;
  autoplay?: boolean;
  muted?: boolean;
  loop?: boolean;
  volume?: number;
  playbackRate?: number;
  onTelemetry: (telemetry: PlayerTelemetry) => void;
}

export class VidMorphPlayerEngine {
  private readonly renderer: VideoFrameRenderer;
  private readonly audioEngine = new AudioEngine();
  private readonly onTelemetry: (telemetry: PlayerTelemetry) => void;

  private loader: MediaSourceAdapter | null = null;
  private demuxer: HevcDemuxer | null = null;
  private hlsSession: HlsSession | null = null;
  private orchestrator: DecoderOrchestrator | null = null;

  private decoderPreference: DecoderPreference;
  private autoplay: boolean;
  private muted: boolean;
  private loop: boolean;
  private volume: number;
  private playbackRate: number;

  private state: PlayerPlaybackState = 'idle';
  private container: MediaContainerFormat = 'mp4';
  private trackMeta: HevcVideoTrackMeta | null = null;
  private audioTrackMeta: AudioTrackMeta | null = null;
  private activeDecoder: ActiveDecoderKind = 'webcodecs-hw';
  private hasAudio = false;
  private errorMsg: string | undefined;

  private frameQueue: DecodedVideoFrame[] = [];
  private pendingSampleQueue: DemuxedVideoSample[] = [];
  private pendingAudioSampleQueue: DemuxedAudioSample[] = [];
  private durationSec = 0;
  private currentTimeSec = 0;
  private bufferedEndSec = 0;

  private mediaAnchorSec = 0;
  private perfAnchorMs = 0;
  private seekTargetSec: number | null = null;
  private droppedFrames = 0;
  private renderedTimestamps: number[] = [];
  private measuredFps = 0;

  private fetchAbort: AbortController | null = null;
  private fetchLoopActive = false;
  private nextReadOffset = 0;
  private totalSize: number | null = null;
  private reachedEof = false;
  private demuxerReadySeen = false;
  private readyResolved = false;
  private orchestratorFlushed = false;
  private firstFrameRendered = false;

  private rafId: number | null = null;
  private telemetryTimer: number | null = null;
  private destroyed = false;

  constructor(options: PlayerEngineOptions) {
    this.renderer = new VideoFrameRenderer(options.canvas);
    this.decoderPreference = options.decoderPreference ?? 'auto';
    this.autoplay = options.autoplay ?? false;
    this.muted = options.muted ?? false;
    this.loop = options.loop ?? false;
    this.volume = options.volume ?? 1;
    this.playbackRate = options.playbackRate ?? 1;
    this.onTelemetry = options.onTelemetry;

    this.audioEngine.setVolume(this.volume);
    this.audioEngine.setMuted(this.muted);
    this.audioEngine.setPlaybackRate(this.playbackRate);
  }

  async loadUrl(url: string, startAtSec = 0): Promise<void> {
    const cleanUrl = url.split(/[?#]/)[0].toLowerCase();
    if (cleanUrl.endsWith('.m3u8')) {
      await this.startHls(url, startAtSec);
      return;
    }
    await this.loadAdapter(new RangeHttpLoader(url), startAtSec, url);
  }

  async loadFile(file: Blob, startAtSec = 0): Promise<void> {
    const nameHint = 'name' in file && typeof file.name === 'string' ? file.name : undefined;
    await this.loadAdapter(new FileMediaLoader(file), startAtSec, nameHint);
  }

  async loadBlobPort(port: MessagePort, startAtSec = 0): Promise<void> {
    await this.loadAdapter(new PortBlobLoader(port), startAtSec);
  }

  private createDemuxer(format: MediaContainerFormat, callbacks: DemuxerCallbacks): HevcDemuxer {
    switch (format) {
      case 'mkv':
        return new MkvHevcDemuxer(callbacks);
      case 'flv':
        return new FlvHevcDemuxer(callbacks);
      case 'ts':
        return new MpegTsHevcDemuxer(callbacks);
      case 'mp4':
      default:
        return new Mp4HevcDemuxer(callbacks);
    }
  }

  private async startHls(url: string, startAtSec: number): Promise<void> {
    this.teardownMedia();
    this.container = 'hls';
    this.state = 'loading';
    this.errorMsg = undefined;
    this.currentTimeSec = startAtSec;
    this.mediaAnchorSec = startAtSec;
    this.readyResolved = false;
    this.emitTelemetry();

    const callbacks = this.createDemuxerCallbacks();
    this.orchestrator = new DecoderOrchestrator(this.decoderPreference);
    this.hlsSession = new HlsSession(url, {
      ...callbacks,
      onDurationUpdate: (durationSec) => {
        if (durationSec > 0) this.durationSec = durationSec;
      },
      onEof: () => {
        this.reachedEof = true;
        this.drainPendingSamples();
      },
      shouldPauseFetch: () =>
        (this.demuxerReadySeen && !this.readyResolved) ||
        (this.readyResolved &&
          (this.pendingSampleQueue.length > 48 || this.frameQueue.length >= MAX_VIDEO_FRAME_QUEUE)),
    });

    try {
      this.startRenderLoop();
      await this.hlsSession.start();
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async loadAdapter(
    adapter: MediaSourceAdapter,
    startAtSec: number,
    sourceHint?: string,
  ): Promise<void> {
    this.teardownMedia();
    this.loader = adapter;
    this.state = 'loading';
    this.errorMsg = undefined;
    this.currentTimeSec = startAtSec;
    this.mediaAnchorSec = startAtSec;
    this.emitTelemetry();

    try {
      const openInfo = await adapter.open();
      this.totalSize = openInfo.size;
      this.nextReadOffset = 0;
      this.reachedEof = false;
      this.readyResolved = false;

      // Read leading chunk to sniff container format (MP4/MKV/FLV/TS/HLS)
      const headChunk: MediaChunk = await adapter.readRange(0, 65536);
      if (headChunk.totalSize !== null) {
        this.totalSize = headChunk.totalSize;
      }

      const detected = detectContainerFormat(headChunk.data, sourceHint) ?? 'mp4';
      if (detected === 'hls' && sourceHint) {
        await this.startHls(sourceHint, startAtSec);
        return;
      }

      this.container = detected;
      this.orchestrator = new DecoderOrchestrator(this.decoderPreference);
      this.demuxer = this.createDemuxer(detected, this.createDemuxerCallbacks());

      if (detected === 'mp4') {
        const bs = await bootstrapMp4MoovIfNeeded(
          adapter,
          headChunk,
          this.demuxer as Mp4HevcDemuxer,
          this.totalSize,
        );
        if (bs.bootstrapped) {
          this.nextReadOffset = bs.nextOffset;
        } else if (headChunk.data.byteLength > 0) {
          const nextExpected = this.demuxer.appendBuffer(headChunk.data, headChunk.offset);
          const seqNext = headChunk.offset + headChunk.data.byteLength;
          this.nextReadOffset =
            nextExpected !== undefined && nextExpected >= 0 && nextExpected !== headChunk.offset
              ? nextExpected
              : seqNext;
          if (headChunk.eof && (this.totalSize === null || this.nextReadOffset >= this.totalSize)) {
            this.reachedEof = true;
          }
        } else {
          this.reachedEof = true;
        }
      } else if (headChunk.data.byteLength > 0) {
        const nextExpected = this.demuxer.appendBuffer(headChunk.data, headChunk.offset);
        if (nextExpected !== undefined && nextExpected >= 0) {
          this.nextReadOffset = nextExpected;
        } else {
          this.nextReadOffset = headChunk.offset + headChunk.data.byteLength;
        }
        if (headChunk.eof && (this.totalSize === null || this.nextReadOffset >= this.totalSize)) {
          this.reachedEof = true;
        }
      } else {
        this.reachedEof = true;
      }

      this.startFetchLoop();
      this.startRenderLoop();
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private createDemuxerCallbacks(): DemuxerCallbacks {
    return {
      onReady: async (info) => {
        if (this.destroyed) return;
        this.demuxerReadySeen = true;
        this.container = info.container;
        this.trackMeta = info.videoTrack;
        this.audioTrackMeta = info.audioTrack;
        this.durationSec = info.durationSec;
        this.hasAudio = info.audioTrack !== null;
        this.renderer.setRotation(info.videoTrack.rotation ?? 0);

        try {
          await this.orchestrator!.init(info.videoTrack, {
            onFrame: (frame) => this.enqueueDecodedFrame(frame),
            onError: (err) => this.fail(err),
            onDecoderChanged: (kind) => {
              this.activeDecoder = kind;
              this.emitTelemetry();
            },
          });

          await this.audioEngine.init(info.audioTrack);
          this.audioEngine.setVolume(this.volume);
          this.audioEngine.setMuted(this.muted);
          this.audioEngine.setPlaybackRate(this.playbackRate);
          this.readyResolved = true;

          if (this.pendingAudioSampleQueue.length > 0) {
            const audioBatch = this.pendingAudioSampleQueue;
            this.pendingAudioSampleQueue = [];
            this.audioEngine.feedSamples(audioBatch);
          }
          this.drainPendingSamples();

          if (this.currentTimeSec > 0.1) {
            await this.seek(this.currentTimeSec);
          }

          if (this.autoplay) {
            await this.play();
          } else {
            this.state = 'ready';
          }
          this.emitTelemetry();
        } catch (err) {
          this.fail(err instanceof Error ? err : new Error(String(err)));
        }
      },
      onVideoSamples: (samples: DemuxedVideoSample[]) => {
        if (this.destroyed) return;
        for (const s of samples) {
          const endSec = (s.ptsUs + s.durationUs) / 1_000_000;
          if (endSec > this.bufferedEndSec) {
            this.bufferedEndSec =
              this.durationSec > 0 ? Math.min(this.durationSec, endSec) : endSec;
          }
          if (endSec > this.durationSec && (this.container === 'ts' || this.container === 'flv')) {
            // Progressive duration update when container header lacked total duration
            this.durationSec = endSec;
          }
          this.pendingSampleQueue.push(s);
        }
        this.drainPendingSamples();
      },
      onAudioSamples: (samples: DemuxedAudioSample[]) => {
        if (this.destroyed) return;
        if (!this.readyResolved) {
          this.pendingAudioSampleQueue.push(...samples);
          return;
        }
        this.audioEngine.feedSamples(samples);
      },
      onError: (err) => {
        this.fail(err);
      },
    };
  }

  private enqueueDecodedFrame(frame: DecodedVideoFrame): void {
    if (this.destroyed) {
      frame.close();
      return;
    }

    // Drop frames strictly before seek target to land immediately on target timestamp
    if (this.seekTargetSec !== null) {
      const frameSec = frame.ptsUs / 1_000_000;
      if (frameSec + 0.02 < this.seekTargetSec) {
        frame.close();
        return;
      }
      this.seekTargetSec = null;
    }

    // Insert sorted by PTS ascending
    let idx = this.frameQueue.length;
    while (idx > 0 && this.frameQueue[idx - 1].ptsUs > frame.ptsUs) {
      idx--;
    }
    this.frameQueue.splice(idx, 0, frame);

    // If still paused/ready and no frame drawn yet, render the very first frame immediately
    if (!this.firstFrameRendered && (this.state === 'ready' || this.state === 'paused')) {
      const first = this.frameQueue.shift()!;
      this.firstFrameRendered = true;
      this.renderer.render(first);
    }
  }

  private drainPendingSamples(): void {
    if (!this.orchestrator || !this.readyResolved || this.orchestrator.isFallbackInProgress()) {
      return;
    }
    while (this.pendingSampleQueue.length > 0) {
      const totalBuffered =
        this.frameQueue.length + this.orchestrator.getQueueSize();
      if (totalBuffered >= MAX_VIDEO_FRAME_QUEUE) {
        break;
      }
      const next = this.pendingSampleQueue.shift()!;
      this.orchestrator.decode(next);
    }
    if (this.reachedEof && this.pendingSampleQueue.length === 0 && !this.orchestratorFlushed) {
      this.orchestratorFlushed = true;
      void this.orchestrator.flush();
    }
  }

  private async startFetchLoop(): Promise<void> {
    if (this.fetchLoopActive || !this.loader || !this.demuxer) return;
    this.fetchLoopActive = true;
    this.fetchAbort = new AbortController();
    const signal = this.fetchAbort.signal;

    try {
      while (!this.destroyed && !signal.aborted && this.loader && this.demuxer) {
        // Wait for async decoder & audio init to finish before racing to EOF on small files
        if (this.demuxerReadySeen && !this.readyResolved) {
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }

        // Backpressure when decoded + pending queues are full
        if (
          this.readyResolved &&
          (this.pendingSampleQueue.length > 48 ||
            this.frameQueue.length >= MAX_VIDEO_FRAME_QUEUE)
        ) {
          await new Promise((r) => setTimeout(r, 30));
          this.drainPendingSamples();
          continue;
        }

        if (this.reachedEof) {
          this.demuxer.flush();
          this.drainPendingSamples();
          break;
        }

        const chunk = await this.loader.readRange(this.nextReadOffset, CHUNK_SIZE, signal);
        if (signal.aborted || this.destroyed) break;

        if (chunk.totalSize !== null) {
          this.totalSize = chunk.totalSize;
        }

        if (chunk.data.byteLength === 0) {
          this.reachedEof = true;
          continue;
        }

        const nextExpected = this.demuxer.appendBuffer(chunk.data, chunk.offset);
        const sequentialNext = chunk.offset + chunk.data.byteLength;
        if (
          nextExpected !== undefined &&
          nextExpected >= 0 &&
          nextExpected !== chunk.offset &&
          (this.readyResolved || nextExpected >= sequentialNext)
        ) {
          this.nextReadOffset = nextExpected;
        } else {
          this.nextReadOffset = sequentialNext;
        }

        if (chunk.eof && this.nextReadOffset >= sequentialNext) {
          // Only mark EOF if MP4Box isn't asking to jump backward (e.g. from moov at tail back to mdat)
          if (this.totalSize === null || this.nextReadOffset >= this.totalSize) {
            this.reachedEof = true;
          }
        }
      }
    } catch (err) {
      if (!signal.aborted && !this.destroyed) {
        this.fail(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      this.fetchLoopActive = false;
    }
  }

  private startRenderLoop(): void {
    if (this.rafId !== null) return;

    const tick = () => {
      if (this.destroyed) return;
      this.drainPendingSamples();

      if (this.state === 'playing') {
        const nowSec = this.getMasterClockSec();
        this.currentTimeSec = nowSec;

        let frameToRender: DecodedVideoFrame | null = null;
        while (this.frameQueue.length > 0) {
          const head = this.frameQueue[0];
          const headSec = head.ptsUs / 1_000_000;

          if (headSec > nowSec + 0.008) {
            break;
          }

          const popped = this.frameQueue.shift()!;
          if (nowSec - headSec > 0.08 && this.frameQueue.length > 0) {
            // Drop stale frame to stay synchronized
            popped.close();
            this.droppedFrames++;
            continue;
          }
          if (frameToRender) {
            frameToRender.close();
          }
          frameToRender = popped;
        }

        if (frameToRender) {
          this.firstFrameRendered = true;
          this.renderer.render(frameToRender);
          this.recordRenderedFrame();
        }

        if (
          this.durationSec > 0 &&
          nowSec >= this.durationSec - 0.02 &&
          this.reachedEof &&
          this.frameQueue.length === 0 &&
          this.pendingSampleQueue.length === 0
        ) {
          if (this.loop) {
            void this.seek(0).then(() => this.play());
          } else {
            this.state = 'ended';
            void this.audioEngine.pause();
            this.emitTelemetry();
          }
        }
      }

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
    this.telemetryTimer = window.setInterval(() => this.emitTelemetry(), 250);
  }

  private recordRenderedFrame(): void {
    const now = performance.now();
    this.renderedTimestamps.push(now);
    const cutoff = now - 1000;
    while (this.renderedTimestamps.length > 0 && this.renderedTimestamps[0] < cutoff) {
      this.renderedTimestamps.shift();
    }
    this.measuredFps = this.renderedTimestamps.length;
  }

  private getMasterClockSec(): number {
    if (this.state !== 'playing') {
      return this.currentTimeSec;
    }
    if (this.audioEngine.isClockRunning() && this.audioEngine.getBufferedAheadSec() > 0) {
      return this.audioEngine.getCurrentTimeSec();
    }
    const elapsedSec = ((performance.now() - this.perfAnchorMs) / 1000) * this.playbackRate;
    return this.mediaAnchorSec + elapsedSec;
  }

  async play(): Promise<void> {
    if (this.destroyed || !this.readyResolved) {
      this.autoplay = true;
      return;
    }
    if (this.state === 'ended') {
      await this.seek(0);
    }
    this.state = 'playing';
    this.mediaAnchorSec = this.currentTimeSec;
    this.perfAnchorMs = performance.now();
    await this.audioEngine.play(this.currentTimeSec);
    this.emitTelemetry();
  }

  async pause(): Promise<void> {
    if (this.state !== 'playing') return;
    this.currentTimeSec = this.getMasterClockSec();
    this.mediaAnchorSec = this.currentTimeSec;
    this.state = 'paused';
    await this.audioEngine.pause();
    this.emitTelemetry();
  }

  async seek(timeSec: number): Promise<void> {
    if ((!this.demuxer && !this.hlsSession) || !this.readyResolved) return;
    const clamped = Math.max(0, Math.min(timeSec, this.durationSec || timeSec));

    let seekInfo: { offset: number; time: number } | null = null;
    if (!this.hlsSession && this.demuxer) {
      seekInfo = this.demuxer.seek(clamped);
      if (!seekInfo) return;
    }

    this.fetchAbort?.abort();
    this.fetchLoopActive = false;

    for (const f of this.frameQueue) f.close();
    this.frameQueue = [];
    this.pendingSampleQueue = [];
    this.pendingAudioSampleQueue = [];
    this.orchestratorFlushed = false;
    this.reachedEof = false;
    this.firstFrameRendered = false;
    if (this.state === 'ended') {
      this.state = 'paused';
    }

    await this.orchestrator?.reset();
    this.audioEngine.seek(clamped);

    this.seekTargetSec = clamped;
    this.currentTimeSec = clamped;
    this.mediaAnchorSec = clamped;
    this.perfAnchorMs = performance.now();
    this.bufferedEndSec = clamped;

    if (this.hlsSession) {
      await this.hlsSession.seek(clamped);
    } else if (seekInfo) {
      this.nextReadOffset = seekInfo.offset;
      this.startFetchLoop();
    }

    this.emitTelemetry();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.audioEngine.setVolume(this.volume);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.audioEngine.setMuted(muted);
  }

  setPlaybackRate(rate: number): void {
    this.currentTimeSec = this.getMasterClockSec();
    this.mediaAnchorSec = this.currentTimeSec;
    this.perfAnchorMs = performance.now();
    this.playbackRate = rate;
    this.audioEngine.setPlaybackRate(rate);
  }

  async setDecoderPreference(preference: DecoderPreference): Promise<void> {
    this.decoderPreference = preference;
    if (!this.orchestrator) return;

    if (!this.readyResolved) {
      if (this.state === 'error' && this.trackMeta) {
        this.errorMsg = undefined;
        this.state = 'loading';
        this.emitTelemetry();
        try {
          await this.orchestrator.setPreference(preference);
          await this.audioEngine.init(this.audioTrackMeta);
          this.audioEngine.setVolume(this.volume);
          this.audioEngine.setMuted(this.muted);
          this.audioEngine.setPlaybackRate(this.playbackRate);
          this.readyResolved = true;

          if (this.pendingAudioSampleQueue.length > 0) {
            const audioBatch = this.pendingAudioSampleQueue;
            this.pendingAudioSampleQueue = [];
            this.audioEngine.feedSamples(audioBatch);
          }
          this.drainPendingSamples();

          if (this.loader && this.demuxer && !this.reachedEof && !this.fetchLoopActive) {
            this.startFetchLoop();
          }

          if (this.autoplay) {
            await this.play();
          } else {
            this.state = 'ready';
          }
          this.emitTelemetry();
        } catch (err) {
          this.fail(err instanceof Error ? err : new Error(String(err)));
        }
      }
      return;
    }

    const resumeTime = this.getMasterClockSec();
    await this.orchestrator.setPreference(preference);
    await this.seek(resumeTime);
  }

  private fail(err: Error): void {
    this.state = 'error';
    this.errorMsg = err.message;
    this.fetchAbort?.abort();
    this.emitTelemetry();
  }

  private emitTelemetry(): void {
    const rawTime = this.state === 'playing' ? this.getMasterClockSec() : this.currentTimeSec;
    const clampedTime = this.durationSec > 0 ? Math.min(rawTime, this.durationSec) : rawTime;
    this.onTelemetry({
      state: this.state,
      container: this.container,
      activeDecoder: this.activeDecoder,
      codec: this.trackMeta?.codec ?? '',
      codecTag: this.trackMeta?.codecTag ?? 'hvc1',
      width: this.trackMeta?.width ?? 0,
      height: this.trackMeta?.height ?? 0,
      bitDepth: this.trackMeta?.parsedHvcC.bitDepthLuma ?? 8,
      fps: this.measuredFps || this.trackMeta?.fps || 0,
      droppedFrames: this.droppedFrames,
      currentTime: clampedTime,
      duration: this.durationSec,
      bufferedEnd: this.bufferedEndSec,
      hasAudio: this.hasAudio,
      audioSupported: this.audioEngine.isSupported,
      error: this.errorMsg,
    });
  }

  private teardownMedia(): void {
    this.fetchAbort?.abort();
    this.fetchLoopActive = false;

    for (const f of this.frameQueue) f.close();
    this.frameQueue = [];
    this.pendingSampleQueue = [];
    this.pendingAudioSampleQueue = [];
    this.reachedEof = false;
    this.demuxerReadySeen = false;
    this.readyResolved = false;
    this.orchestratorFlushed = false;
    this.firstFrameRendered = false;
    this.seekTargetSec = null;
    this.bufferedEndSec = 0;
    this.droppedFrames = 0;
    this.measuredFps = 0;
    this.renderedTimestamps = [];
    this.trackMeta = null;
    this.audioTrackMeta = null;
    this.hasAudio = false;

    this.audioEngine.reset();
    this.orchestrator?.close();
    this.orchestrator = null;
    this.hlsSession?.destroy();
    this.hlsSession = null;
    this.demuxer?.destroy();
    this.demuxer = null;
    this.loader?.close();
    this.loader = null;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    this.teardownMedia();
    this.audioEngine.close();
    this.renderer.destroy();
  }
}
