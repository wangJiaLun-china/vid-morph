import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HEVCDecoder } from '@hevcjs/core/decoder';
import type { DemuxedAudioSample, DemuxedVideoSample } from '../src/core/decoders/types';
import { convertHvccSampleToAnnexB } from '../src/core/demuxer/hevc-nal-converter';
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

describe('MpegTsHevcDemuxer', () => {
  it('demuxes real MPEG-TS HEVC+ADTS AAC in 16KB chunks and decodes frames via WASM', async () => {
    const bytes = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_hevc.ts')));
    let ready: DemuxerReadyInfo | null = null;
    const videoSamples: DemuxedVideoSample[] = [];
    const audioSamples: DemuxedAudioSample[] = [];

    const demuxer = new MpegTsHevcDemuxer({
      onReady: (info) => {
        ready = info;
      },
      onVideoSamples: (s) => videoSamples.push(...s),
      onAudioSamples: (s) => audioSamples.push(...s),
      onError: (err) => {
        throw err;
      },
    });

    for (let off = 0; off < bytes.byteLength; off += 16384) {
      demuxer.appendBuffer(bytes.subarray(off, Math.min(off + 16384, bytes.byteLength)), off);
    }
    demuxer.flush();
    demuxer.destroy();

    expect(ready).not.toBeNull();
    expect(ready!.container).toBe('ts');
    expect(ready!.videoTrack.width).toBe(320);
    expect(ready!.videoTrack.height).toBe(180);
    expect(ready!.videoTrack.hvcCBytes[0]).toBe(1);
    expect(ready!.videoTrack.codec).toMatch(/^hvc1\./);
    expect(videoSamples.length).toBeGreaterThanOrEqual(30);
    expect(videoSamples.some((s) => s.isKeyframe)).toBe(true);
    expect(ready!.audioTrack?.codec).toBe('mp4a.40.2');
    expect(ready!.audioTrack?.description?.byteLength).toBe(2);
    expect(audioSamples.length).toBeGreaterThan(0);

    ensureGlobalHevcModule();
    const decoder = await HEVCDecoder.create({ wasmBinaryUrl: wasmBinPath });
    let decodedFrames = 0;
    let nonZero = false;
    try {
      for (const s of videoSamples) {
        const annexB = convertHvccSampleToAnnexB(
          s.data,
          ready!.videoTrack.parsedHvcC.nalLengthSize,
          ready!.videoTrack.parsedHvcC.paramSets,
          s.isKeyframe,
        );
        decoder.feed(annexB);
        for (const f of decoder.drain()) {
          decodedFrames++;
          expect(f.width).toBe(320);
          expect(f.height).toBe(180);
          if (!nonZero) nonZero = f.y.some((v) => v > 0);
        }
      }
      for (const f of decoder.flush()) {
        decodedFrames++;
        if (!nonZero) nonZero = f.y.some((v) => v > 0);
      }
    } finally {
      decoder.destroy();
    }

    expect(decodedFrames).toBe(videoSamples.length);
    expect(nonZero).toBe(true);
  });
});
