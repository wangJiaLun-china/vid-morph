import {
  parseHlsManifest,
  pickPreferredVariant,
  type HlsByteRange,
  type HlsSegment,
} from '../demuxer/hls-manifest';
import { Mp4HevcDemuxer } from '../demuxer/mp4-hevc-demuxer';
import { MpegTsHevcDemuxer } from '../demuxer/mpegts-hevc-demuxer';
import type { DemuxerCallbacks } from '../demuxer/types';

export interface HlsSessionCallbacks extends DemuxerCallbacks {
  onDurationUpdate?: (durationSec: number, isLive: boolean) => void;
  onEof?: () => void;
  shouldPauseFetch: () => boolean;
}

async function fetchBytes(
  url: string,
  byteRange: HlsByteRange | undefined,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const headers: Record<string, string> = {};
  if (byteRange) {
    headers.Range = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
  }
  const resp = await fetch(url, {
    credentials: 'include',
    headers,
    signal,
  });
  if (!resp.ok) {
    throw new Error(`HLS fetch failed (${resp.status}) for ${url}`);
  }
  return new Uint8Array(await resp.arrayBuffer());
}

export class HlsSession {
  private readonly url: string;
  private readonly callbacks: HlsSessionCallbacks;

  private mediaPlaylistUrl = '';
  private segments: HlsSegment[] = [];
  private isLive = false;
  private targetDuration = 6;
  private isFmp4Mode = false;
  private totalDurationSec = 0;

  private mp4Demuxer: Mp4HevcDemuxer | null = null;
  private tsDemuxer: MpegTsHevcDemuxer | null = null;
  private fmp4VirtualOffset = 0;
  private initCache = new Map<string, Uint8Array>();

  private currentIndex = 0;
  private lastDownloadedSequence = -1;
  private abortController: AbortController | null = null;
  private destroyed = false;
  private readyFired = false;

  constructor(url: string, callbacks: HlsSessionCallbacks) {
    this.url = url;
    this.callbacks = callbacks;
  }

  async start(): Promise<void> {
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const text = await this.fetchText(this.url, signal);
    let parsed = parseHlsManifest(text, this.url);

    if (parsed.type === 'master') {
      const chosen = pickPreferredVariant(parsed.variants);
      if (!chosen) {
        throw new Error('HLS master playlist has no playable variants');
      }
      this.mediaPlaylistUrl = chosen.uri;
      const mediaText = await this.fetchText(this.mediaPlaylistUrl, signal);
      parsed = parseHlsManifest(mediaText, this.mediaPlaylistUrl);
    } else {
      this.mediaPlaylistUrl = this.url;
    }

    if (parsed.type !== 'media' || parsed.segments.length === 0) {
      throw new Error('HLS media playlist contains no segments');
    }

    this.segments = parsed.segments;
    this.isLive = parsed.isLive;
    this.targetDuration = parsed.targetDuration;
    this.totalDurationSec = parsed.isLive ? 0 : parsed.totalDurationSec;
    this.isFmp4Mode =
      parsed.hasInitMap ||
      parsed.segments.some((s) => {
        const clean = s.uri.split(/[?#]/)[0].toLowerCase();
        return clean.endsWith('.m4s') || clean.endsWith('.mp4');
      });

    this.callbacks.onDurationUpdate?.(this.totalDurationSec, this.isLive);

    // For live streams, start near the live edge (last 3 segments)
    this.currentIndex = this.isLive ? Math.max(0, this.segments.length - 3) : 0;

    this.initDemuxer();
    void this.runDownloadLoop();
  }

  private initDemuxer(): void {
    const wrappedCallbacks: DemuxerCallbacks = {
      onReady: (info) => {
        if (this.readyFired) return;
        this.readyFired = true;
        this.callbacks.onReady({
          ...info,
          container: 'hls',
          durationSec: this.totalDurationSec || info.durationSec,
          isLive: this.isLive,
        });
      },
      onVideoSamples: (samples) => this.callbacks.onVideoSamples(samples),
      onAudioSamples: (samples) => this.callbacks.onAudioSamples(samples),
      onError: (err) => this.callbacks.onError(err),
    };

    if (this.isFmp4Mode) {
      this.fmp4VirtualOffset = 0;
      this.mp4Demuxer = new Mp4HevcDemuxer(wrappedCallbacks, 'hls');
    } else {
      this.tsDemuxer = new MpegTsHevcDemuxer(wrappedCallbacks, 'hls');
    }
  }

  private async fetchText(url: string, signal: AbortSignal): Promise<string> {
    const resp = await fetch(url, { credentials: 'include', signal });
    if (!resp.ok) {
      throw new Error(`HLS playlist HTTP ${resp.status}`);
    }
    return resp.text();
  }

  private async ensureFmp4InitAppended(seg: HlsSegment, signal: AbortSignal): Promise<void> {
    if (!seg.initSegmentUri || !this.mp4Demuxer) return;
    if (this.fmp4VirtualOffset > 0) return;

    const cacheKey = `${seg.initSegmentUri}#${seg.initByteRange?.offset ?? 0}-${seg.initByteRange?.length ?? ''}`;
    let initBytes = this.initCache.get(cacheKey);
    if (!initBytes) {
      initBytes = await fetchBytes(seg.initSegmentUri, seg.initByteRange, signal);
      this.initCache.set(cacheKey, initBytes);
    }
    this.mp4Demuxer.appendBuffer(initBytes, this.fmp4VirtualOffset);
    this.fmp4VirtualOffset += initBytes.byteLength;
  }

  private async runDownloadLoop(): Promise<void> {
    const signal = this.abortController?.signal;
    if (!signal) return;

    try {
      while (!this.destroyed && !signal.aborted) {
        if (this.callbacks.shouldPauseFetch()) {
          await new Promise((r) => setTimeout(r, 40));
          continue;
        }

        if (this.currentIndex >= this.segments.length) {
          if (!this.isLive) {
            this.mp4Demuxer?.flush();
            this.tsDemuxer?.flush();
            this.callbacks.onEof?.();
            break;
          }

          // Live playlist refresh
          await new Promise((r) =>
            setTimeout(r, Math.max(1000, (this.targetDuration * 1000) / 2)),
          );
          if (signal.aborted || this.destroyed) break;
          const refreshedText = await this.fetchText(this.mediaPlaylistUrl, signal);
          const refreshed = parseHlsManifest(refreshedText, this.mediaPlaylistUrl);
          if (refreshed.type === 'media') {
            this.isLive = refreshed.isLive;
            this.segments = refreshed.segments;
            const nextIdx = this.segments.findIndex(
              (s) => s.sequence > this.lastDownloadedSequence,
            );
            this.currentIndex = nextIdx >= 0 ? nextIdx : this.segments.length;
          }
          continue;
        }

        const seg = this.segments[this.currentIndex++];
        if (this.isFmp4Mode && this.mp4Demuxer) {
          await this.ensureFmp4InitAppended(seg, signal);
          const data = await fetchBytes(seg.uri, seg.byteRange, signal);
          if (signal.aborted || this.destroyed) break;
          this.mp4Demuxer.appendBuffer(data, this.fmp4VirtualOffset);
          this.fmp4VirtualOffset += data.byteLength;
        } else if (this.tsDemuxer) {
          const data = await fetchBytes(seg.uri, seg.byteRange, signal);
          if (signal.aborted || this.destroyed) break;
          this.tsDemuxer.appendBuffer(data, 0);
          this.tsDemuxer.flushSegment();
        }
        this.lastDownloadedSequence = seg.sequence;
      }
    } catch (err) {
      if (!signal.aborted && !this.destroyed) {
        this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  async seek(timeSec: number): Promise<number> {
    if (this.isLive || this.segments.length === 0) {
      return timeSec;
    }

    this.abortController?.abort();
    this.abortController = new AbortController();

    let targetIdx = 0;
    for (let i = 0; i < this.segments.length; i++) {
      if (this.segments[i].startTimeSec <= timeSec) {
        targetIdx = i;
      } else {
        break;
      }
    }

    this.currentIndex = targetIdx;
    this.lastDownloadedSequence = this.segments[targetIdx].sequence - 1;

    if (this.isFmp4Mode && this.mp4Demuxer) {
      // Reset virtual offset & recreate demuxer preserving ready state
      this.mp4Demuxer.destroy();
      this.fmp4VirtualOffset = 0;
      this.mp4Demuxer = new Mp4HevcDemuxer(
        {
          onReady: () => {},
          onVideoSamples: (samples) => this.callbacks.onVideoSamples(samples),
          onAudioSamples: (samples) => this.callbacks.onAudioSamples(samples),
          onError: (err) => this.callbacks.onError(err),
        },
        'hls',
      );
    } else if (this.tsDemuxer) {
      this.tsDemuxer.flushSegment();
    }

    void this.runDownloadLoop();
    return this.segments[targetIdx].startTimeSec;
  }

  destroy(): void {
    this.destroyed = true;
    this.abortController?.abort();
    this.mp4Demuxer?.destroy();
    this.mp4Demuxer = null;
    this.tsDemuxer?.destroy();
    this.tsDemuxer = null;
    this.initCache.clear();
  }
}
