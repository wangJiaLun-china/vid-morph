import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HEVCDecoder } from '@hevcjs/core/decoder';
import { Mp4HevcDemuxer, type DemuxerReadyInfo } from '../src/core/demuxer/mp4-hevc-demuxer';
import { convertHvccSampleToAnnexB } from '../src/core/demuxer/hevc-nal-converter';
import { PtsReorderQueue } from '../src/core/decoders/pts-reorder-queue';
import type { DemuxedVideoSample } from '../src/core/decoders/types';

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

function demuxFixture(fileName: string): {
  ready: DemuxerReadyInfo;
  samples: DemuxedVideoSample[];
} {
  const bytes = new Uint8Array(fs.readFileSync(path.join(fixturesDir, fileName)));
  let ready: DemuxerReadyInfo | null = null;
  const samples: DemuxedVideoSample[] = [];
  const demuxer = new Mp4HevcDemuxer({
    onReady: (info) => {
      ready = info;
    },
    onVideoSamples: (list) => samples.push(...list),
    onAudioSamples: () => {},
    onError: (err) => {
      throw err;
    },
  });

  demuxer.appendBuffer(bytes, 0);
  demuxer.flush();
  demuxer.destroy();
  if (!ready) throw new Error(`Missing ready for ${fileName}`);
  return { ready, samples };
}

async function decodeWithHevcJs(fileName: string) {
  ensureGlobalHevcModule();
  const { ready, samples } = demuxFixture(fileName);
  const decoder = await HEVCDecoder.create({
    wasmBinaryUrl: wasmBinPath,
  });
  const ptsQueue = new PtsReorderQueue();
  const decodedPts: number[] = [];
  let firstFrameNonZero = false;
  let lastWidth = 0;
  let lastHeight = 0;
  let lastBitDepth = 0;

  try {
    for (const s of samples) {
      const annexB = convertHvccSampleToAnnexB(
        s.data,
        ready.videoTrack.parsedHvcC.nalLengthSize,
        ready.videoTrack.parsedHvcC.paramSets,
        s.isKeyframe,
      );
      ptsQueue.push(s.ptsUs, s.durationUs, s.isKeyframe);
      decoder.feed(annexB);
      const drained = decoder.drain();
      const suppressed = decoder.takeSuppressedPictures();
      if (suppressed.length > 0) ptsQueue.discardSuppressed(suppressed.length);
      for (const f of drained) {
        lastWidth = f.width;
        lastHeight = f.height;
        lastBitDepth = f.bitDepth;
        if (!firstFrameNonZero) {
          firstFrameNonZero = f.y.some((v) => v > 0);
        }
        const ts = ptsQueue.popNext();
        if (ts) decodedPts.push(ts.ptsUs);
      }
    }

    const flushed = decoder.flush();
    const suppressedTail = decoder.takeSuppressedPictures();
    if (suppressedTail.length > 0) ptsQueue.discardSuppressed(suppressedTail.length);
    for (const f of flushed) {
      lastWidth = f.width;
      lastHeight = f.height;
      lastBitDepth = f.bitDepth;
      if (!firstFrameNonZero) {
        firstFrameNonZero = f.y.some((v) => v > 0);
      }
      const ts = ptsQueue.popNext();
      if (ts) decodedPts.push(ts.ptsUs);
    }
  } finally {
    decoder.destroy();
  }

  return {
    sampleCount: samples.length,
    decodedCount: decodedPts.length,
    decodedPts,
    lastWidth,
    lastHeight,
    lastBitDepth,
    firstFrameNonZero,
  };
}

describe('HEVC WASM decoder integration (@hevcjs/core)', () => {
  it('decodes real 8-bit hvc1 MP4 into 320x180 YUV frames', async () => {
    const res = await decodeWithHevcJs('sample_hvc1_faststart.mp4');
    expect(res.decodedCount).toBe(res.sampleCount);
    expect(res.lastWidth).toBe(320);
    expect(res.lastHeight).toBe(180);
    expect(res.lastBitDepth).toBe(8);
    expect(res.firstFrameNonZero).toBe(true);
  });

  it('decodes real hev1 B-frame MP4 with monotonic display PTS', async () => {
    const res = await decodeWithHevcJs('sample_hev1_moov_end.mp4');
    expect(res.decodedCount).toBe(res.sampleCount);
    expect(res.lastWidth).toBe(320);
    expect(res.lastHeight).toBe(180);
    for (let i = 1; i < res.decodedPts.length; i++) {
      expect(res.decodedPts[i]).toBeGreaterThanOrEqual(res.decodedPts[i - 1]);
    }
  });

  it('decodes real 10-bit Main10 HEVC MP4', async () => {
    const res = await decodeWithHevcJs('sample_hevc_10bit.mp4');
    expect(res.decodedCount).toBe(res.sampleCount);
    expect(res.lastWidth).toBe(320);
    expect(res.lastHeight).toBe(180);
    expect(res.lastBitDepth).toBe(10);
    expect(res.firstFrameNonZero).toBe(true);
  });
});
