import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HEVCDecoder } from '@hevcjs/core/decoder';
import type { DemuxedVideoSample } from '../src/core/decoders/types';
import { convertHvccSampleToAnnexB } from '../src/core/demuxer/hevc-nal-converter';
import { parseHlsManifest, pickPreferredVariant } from '../src/core/demuxer/hls-manifest';
import { Mp4HevcDemuxer } from '../src/core/demuxer/mp4-hevc-demuxer';
import { MpegTsHevcDemuxer } from '../src/core/demuxer/mpegts-hevc-demuxer';
import type { DemuxerReadyInfo } from '../src/core/demuxer/types';

const require = createRequire(import.meta.url);
const fixturesDir = path.resolve(process.cwd(), 'test-fixtures/generated');
const wasmJsPath = path.resolve(
  process.cwd(),
  'node_modules/@hevcjs/core/dist/wasm/hevc-decode.js',
);
const wasmBinPath = path.resolve(
  process.cwd(),
  'node_modules/@hevcjs/core/dist/wasm/hevc-decode.wasm',
);

function ensureGlobalHevcModule(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.HEVCDecoderModule !== 'function') {
    const code = fs.readFileSync(wasmJsPath, 'utf8');
    const modObj: { exports: unknown } = { exports: {} };
    const fn = vm.compileFunction(
      code,
      ['exports', 'require', 'module', '__filename', '__dirname'],
      { filename: wasmJsPath },
    );
    fn(modObj.exports, require, modObj, wasmJsPath, path.dirname(wasmJsPath));
    g.HEVCDecoderModule = modObj.exports;
  }
}

describe('HLS Manifest & Segment Demuxing/Decoding', () => {
  it('parses master playlists and picks HEVC variant', () => {
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
h264/720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.90,mp4a.40.2"
hevc/1080p.m3u8
`;
    const parsed = parseHlsManifest(master, 'https://cdn.example.com/live/master.m3u8');
    expect(parsed.type).toBe('master');
    if (parsed.type === 'master') {
      expect(parsed.variants).toHaveLength(2);
      const chosen = pickPreferredVariant(parsed.variants);
      expect(chosen?.uri).toBe('https://cdn.example.com/live/hevc/1080p.m3u8');
    }
  });

  it('parses and decodes generated HLS-TS segments end-to-end', async () => {
    const m3u8Text = fs.readFileSync(path.join(fixturesDir, 'hls_ts/index.m3u8'), 'utf8');
    const parsed = parseHlsManifest(m3u8Text, 'http://localhost:4173/fixtures/hls_ts/index.m3u8');
    expect(parsed.type).toBe('media');
    if (parsed.type !== 'media') return;

    expect(parsed.isLive).toBe(false);
    expect(parsed.hasInitMap).toBe(false);
    expect(parsed.segments.length).toBeGreaterThanOrEqual(2);

    let ready = null as DemuxerReadyInfo | null;
    const samples: DemuxedVideoSample[] = [];
    const demuxer = new MpegTsHevcDemuxer(
      {
        onReady: (i) => {
          ready = i;
        },
        onVideoSamples: (s) => samples.push(...s),
        onAudioSamples: () => {},
        onError: (e) => {
          throw e;
        },
      },
      'hls',
    );

    for (const seg of parsed.segments) {
      const segFile = path.basename(new URL(seg.uri).pathname);
      const bytes = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'hls_ts', segFile)));
      demuxer.appendBuffer(bytes, 0);
      demuxer.flushSegment();
    }
    demuxer.flush();
    demuxer.destroy();

    expect(ready?.container).toBe('hls');
    expect(samples.length).toBeGreaterThanOrEqual(40);

    ensureGlobalHevcModule();
    const decoder = await HEVCDecoder.create({ wasmBinaryUrl: wasmBinPath });
    let decoded = 0;
    try {
      for (const s of samples) {
        const annexB = convertHvccSampleToAnnexB(
          s.data,
          ready!.videoTrack.parsedHvcC.nalLengthSize,
          ready!.videoTrack.parsedHvcC.paramSets,
          s.isKeyframe,
        );
        decoder.feed(annexB);
        decoded += decoder.drain().length;
      }
      decoded += decoder.flush().length;
    } finally {
      decoder.destroy();
    }
    expect(decoded).toBe(samples.length);
  });

  it('parses and decodes generated HLS-fMP4 segments end-to-end', async () => {
    const m3u8Text = fs.readFileSync(path.join(fixturesDir, 'hls_fmp4/index.m3u8'), 'utf8');
    const parsed = parseHlsManifest(m3u8Text, 'http://localhost:4173/fixtures/hls_fmp4/index.m3u8');
    expect(parsed.type).toBe('media');
    if (parsed.type !== 'media') return;

    expect(parsed.hasInitMap).toBe(true);
    expect(parsed.segments.length).toBeGreaterThanOrEqual(2);
    expect(parsed.segments[0].initSegmentUri).toContain('init.mp4');

    let ready = null as DemuxerReadyInfo | null;
    const samples: DemuxedVideoSample[] = [];
    const demuxer = new Mp4HevcDemuxer(
      {
        onReady: (i) => {
          ready = i;
        },
        onVideoSamples: (s) => samples.push(...s),
        onAudioSamples: () => {},
        onError: (e) => {
          throw e;
        },
      },
      'hls',
    );

    const initFile = path.basename(new URL(parsed.segments[0].initSegmentUri!).pathname);
    const initBytes = new Uint8Array(
      fs.readFileSync(path.join(fixturesDir, 'hls_fmp4', initFile)),
    );
    let virtualOffset = 0;
    demuxer.appendBuffer(initBytes, virtualOffset);
    virtualOffset += initBytes.byteLength;

    for (const seg of parsed.segments) {
      const segFile = path.basename(new URL(seg.uri).pathname);
      const bytes = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'hls_fmp4', segFile)));
      demuxer.appendBuffer(bytes, virtualOffset);
      virtualOffset += bytes.byteLength;
    }
    demuxer.flush();
    demuxer.destroy();

    expect(ready?.container).toBe('hls');
    expect(ready?.videoTrack.width).toBe(320);
    expect(ready?.videoTrack.height).toBe(180);
    expect(samples.length).toBeGreaterThanOrEqual(40);

    ensureGlobalHevcModule();
    const decoder = await HEVCDecoder.create({ wasmBinaryUrl: wasmBinPath });
    let decoded = 0;
    try {
      for (const s of samples) {
        const annexB = convertHvccSampleToAnnexB(
          s.data,
          ready!.videoTrack.parsedHvcC.nalLengthSize,
          ready!.videoTrack.parsedHvcC.paramSets,
          s.isKeyframe,
        );
        decoder.feed(annexB);
        decoded += decoder.drain().length;
      }
      decoded += decoder.flush().length;
    } finally {
      decoder.destroy();
    }
    expect(decoded).toBe(samples.length);
  });
});
