// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayManager } from '../src/content/overlay-manager';
import { AudioEngine } from '../src/core/audio/audio-engine';
import { DecoderOrchestrator } from '../src/core/decoders/decoder-orchestrator';
import type { DemuxedVideoSample } from '../src/core/decoders/types';
import { MpegTsHevcDemuxer } from '../src/core/demuxer/mpegts-hevc-demuxer';
import type { DemuxerReadyInfo } from '../src/core/demuxer/types';
import { HlsSession } from '../src/core/player/hls-session';
import { DEFAULT_SETTINGS } from '../src/shared/storage';

const fixturesDir = path.resolve(process.cwd(), 'test-fixtures/generated');

describe('Bugfix Regressions', () => {
  const originalGlobals = {
    AudioContext: globalThis.AudioContext,
    AudioDecoder: globalThis.AudioDecoder,
    EncodedAudioChunk: globalThis.EncodedAudioChunk,
    EncodedVideoChunk: globalThis.EncodedVideoChunk,
    VideoDecoder: globalThis.VideoDecoder,
    fetch: globalThis.fetch,
    chrome: (globalThis as Record<string, unknown>).chrome,
    ResizeObserver: globalThis.ResizeObserver,
  };

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    globalThis.AudioContext = originalGlobals.AudioContext;
    globalThis.AudioDecoder = originalGlobals.AudioDecoder;
    globalThis.EncodedAudioChunk = originalGlobals.EncodedAudioChunk;
    globalThis.EncodedVideoChunk = originalGlobals.EncodedVideoChunk;
    globalThis.VideoDecoder = originalGlobals.VideoDecoder;
    globalThis.fetch = originalGlobals.fetch;
    (globalThis as Record<string, unknown>).chrome = originalGlobals.chrome;
    globalThis.ResizeObserver = originalGlobals.ResizeObserver;
    vi.restoreAllMocks();
  });

  it('AudioEngine reports isClockRunning=false when suspended, closes previous AudioContext on re-init, and preserves future audio across playbackRate changes', async () => {
    const createdContexts: FakeAudioContext[] = [];

    class FakeAudioContext {
      state: AudioContextState = 'suspended';
      currentTime = 0;
      destination = {};
      closeCount = 0;
      startedSources: Array<{ playbackRate: { value: number }; startAt: number; offset: number }> =
        [];

      constructor() {
        createdContexts.push(this);
      }

      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
      }

      createBuffer(channels: number, length: number, sampleRate: number) {
        const planes = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: (ch: number) => planes[ch],
        };
      }

      createBufferSource() {
        const record = {
          buffer: null as unknown,
          playbackRate: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
          onended: null as (() => void) | null,
          start: (startAt = 0, offset = 0) => {
            record.startAt = startAt;
            record.offset = offset;
            this.startedSources.push({
              playbackRate: { value: record.playbackRate.value },
              startAt,
              offset,
            });
          },
          stop: vi.fn(),
          startAt: 0,
          offset: 0,
        };
        return record;
      }

      async suspend() {
        this.state = 'suspended';
      }

      async resume() {
        this.state = 'running';
      }

      async close() {
        this.closeCount++;
        this.state = 'closed';
      }
    }

    let decoderOutputCb: ((data: unknown) => void) | null = null;
    class FakeAudioDecoder {
      state = 'unconfigured';
      constructor(init: { output: (data: unknown) => void }) {
        decoderOutputCb = init.output;
      }
      static async isConfigSupported(cfg: AudioDecoderConfig) {
        return { supported: true, config: cfg };
      }
      configure() {
        this.state = 'configured';
      }
      decode() {
        // Handled manually via decoderOutputCb in test
      }
      reset() {
        this.state = 'unconfigured';
      }
      close() {
        this.state = 'closed';
      }
    }

    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.AudioDecoder = FakeAudioDecoder as unknown as typeof AudioDecoder;

    const engine = new AudioEngine();
    const ok1 = await engine.init({
      id: 2,
      codec: 'mp4a.40.2',
      sampleRate: 48000,
      channelCount: 2,
      timescale: 48000,
      durationSec: 5,
    });
    expect(ok1).toBe(true);
    expect(createdContexts).toHaveLength(1);

    // Simulate autoplay policy keeping AudioContext suspended despite play()
    const ctx1 = createdContexts[0];
    ctx1.resume = async () => {
      ctx1.state = 'suspended';
    };
    await engine.play(0);
    expect(engine.isClockRunning()).toBe(false);

    // Once resumed to running, clock should report running
    ctx1.state = 'running';
    expect(engine.isClockRunning()).toBe(true);

    // Re-initializing closes the prior AudioContext instead of leaking it
    const ok2 = await engine.init({
      id: 2,
      codec: 'mp4a.40.2',
      sampleRate: 48000,
      channelCount: 2,
      timescale: 48000,
      durationSec: 5,
    });
    expect(ok2).toBe(true);
    expect(ctx1.closeCount).toBe(1);
    expect(createdContexts).toHaveLength(2);

    const ctx2 = createdContexts[1];
    ctx2.state = 'running';
    await engine.play(0);

    // Emit a decoded audio frame spanning 0.5s - 1.5s
    expect(decoderOutputCb).not.toBeNull();
    decoderOutputCb!({
      numberOfFrames: 48000,
      numberOfChannels: 2,
      sampleRate: 48000,
      timestamp: 500_000,
      copyTo: vi.fn(),
      close: vi.fn(),
    });
    expect(ctx2.startedSources).toHaveLength(1);
    expect(ctx2.startedSources[0].playbackRate.value).toBe(1);

    // Changing playback rate re-schedules remaining audio instead of clearing to silence
    ctx2.currentTime = 0.25;
    engine.setPlaybackRate(1.5);
    expect(ctx2.startedSources).toHaveLength(2);
    expect(ctx2.startedSources[1].playbackRate.value).toBe(1.5);

    engine.close();
  });

  it('OverlayManager keeps overlay mounted when <video> lives inside an open Shadow DOM', async () => {
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        getURL: (p: string) => `chrome-extension://test-ext/${p}`,
      },
    };
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const video = document.createElement('video');
    video.pause = () => {};
    shadow.appendChild(video);
    document.body.appendChild(host);

    expect(document.contains(video)).toBe(false);
    expect(video.isConnected).toBe(true);

    const manager = new OverlayManager();
    manager.mount('v-shadow', video, 'https://example.com/test.mp4', DEFAULT_SETTINGS);
    expect(manager.hasOverlay('v-shadow')).toBe(true);
    expect(manager.getActiveCount()).toBe(1);

    // Trigger Resize sync check while attached inside Shadow DOM and flush rAF
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 40));
    expect(manager.hasOverlay('v-shadow')).toBe(true);

    // Removing the shadow host disconnects the video and triggers unmount on next sync
    host.remove();
    expect(video.isConnected).toBe(false);
    window.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 40));
    expect(manager.hasOverlay('v-shadow')).toBe(false);

    manager.destroy();
  });

  it('MpegTsHevcDemuxer parses real hvcC metadata from parseHvcC rather than hardcoded constants', () => {
    const bytes = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_hevc.ts')));
    let ready: DemuxerReadyInfo | null = null;
    const demuxer = new MpegTsHevcDemuxer({
      onReady: (info) => {
        ready = info;
      },
      onVideoSamples: () => {},
      onAudioSamples: () => {},
      onError: (err) => {
        throw err;
      },
    });

    demuxer.appendBuffer(bytes, 0);
    demuxer.flush();
    demuxer.destroy();

    expect(ready).not.toBeNull();
    expect(ready!.videoTrack.parsedHvcC.nalLengthSize).toBe(4);
    expect(ready!.videoTrack.parsedHvcC.paramSets.length).toBeGreaterThanOrEqual(3);
    expect(ready!.videoTrack.parsedHvcC.generalLevelIdc).toBeGreaterThan(0);
    // Ensure parsedHvcC matches actual hvcCBytes byte-level fields
    const hvcC = ready!.videoTrack.hvcCBytes;
    const expectedLevel = hvcC[12];
    expect(ready!.videoTrack.parsedHvcC.generalLevelIdc).toBe(expectedLevel);
  });

  it('HlsSession emits onEof when a VOD HLS stream finishes downloading all segments', async () => {
    const tsBytes = fs.readFileSync(path.join(fixturesDir, 'sample_hevc.ts'));
    const playlistText = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:2',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('.m3u8')) {
        return new Response(playlistText, { status: 200 });
      }
      return new Response(tsBytes, { status: 200 });
    }) as unknown as typeof fetch;

    let readyFired = false;
    const samples: DemuxedVideoSample[] = [];
    let eofFired = false;

    const eofPromise = new Promise<void>((resolve, reject) => {
      const session = new HlsSession('https://example.com/vod/index.m3u8', {
        onReady: () => {
          readyFired = true;
        },
        onVideoSamples: (s) => samples.push(...s),
        onAudioSamples: () => {},
        onEof: () => {
          eofFired = true;
          resolve();
        },
        onError: reject,
        shouldPauseFetch: () => false,
      });
      void session.start().catch(reject);
    });

    await eofPromise;
    expect(readyFired).toBe(true);
    expect(samples.length).toBeGreaterThanOrEqual(30);
    expect(eofFired).toBe(true);
  });

  it('DecoderOrchestrator retries initialization when setPreference is called after an init failure', async () => {
    delete (globalThis as Record<string, unknown>).VideoDecoder;

    const orchestrator = new DecoderOrchestrator('webcodecs');
    const dummyTrack = {
      id: 1,
      codec: 'hvc1.1.6.L93.B0',
      codecTag: 'hvc1' as const,
      width: 320,
      height: 180,
      timescale: 90000,
      durationSec: 2,
      fps: 30,
      hvcCBytes: new Uint8Array(23),
      parsedHvcC: {
        configurationVersion: 1,
        generalProfileSpace: 0,
        generalTierFlag: 0,
        generalProfileIdc: 1,
        generalLevelIdc: 93,
        chromaFormat: 1,
        bitDepthLuma: 8 as const,
        bitDepthChroma: 8 as const,
        nalLengthSize: 4 as const,
        paramSets: [],
      },
    };

    await expect(
      orchestrator.init(dummyTrack, {
        onFrame: () => {},
        onError: () => {},
        onDecoderChanged: () => {},
      }),
    ).rejects.toThrow(/unavailable/i);

    // Even with the SAME preference 'webcodecs', activeAdapter is null so setPreference must retry instead of no-oping
    let configured = false;
    class FakeVideoDecoder {
      state = 'configured';
      static async isConfigSupported(cfg: VideoDecoderConfig) {
        return { supported: true, config: cfg };
      }
      configure() {
        configured = true;
      }
      close() {
        this.state = 'closed';
      }
    }
    globalThis.VideoDecoder = FakeVideoDecoder as unknown as typeof VideoDecoder;
    globalThis.EncodedVideoChunk = class {} as unknown as typeof EncodedVideoChunk;

    await orchestrator.setPreference('webcodecs');
    expect(configured).toBe(true);
    expect(orchestrator.activeKind).toBe('webcodecs-hw');
    orchestrator.close();
  });
});
