import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HEVCDecoder } from '@hevcjs/core/decoder';
import type { DemuxedAudioSample, DemuxedVideoSample } from '../src/core/decoders/types';
import { FlvHevcDemuxer } from '../src/core/demuxer/flv-hevc-demuxer';
import { convertHvccSampleToAnnexB } from '../src/core/demuxer/hevc-nal-converter';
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

describe('FlvHevcDemuxer', () => {
  it('demuxes real Enhanced FLV HEVC+AAC in 16KB chunks and decodes frames via WASM', async () => {
    const bytes = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_hevc.flv')));
    let ready = null as DemuxerReadyInfo | null;
    const videoSamples: DemuxedVideoSample[] = [];
    const audioSamples: DemuxedAudioSample[] = [];

    const demuxer = new FlvHevcDemuxer({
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
    expect(ready!.container).toBe('flv');
    expect(ready!.videoTrack.width).toBe(320);
    expect(ready!.videoTrack.height).toBe(180);
    expect(ready!.videoTrack.hvcCBytes[0]).toBe(1);
    expect(videoSamples.length).toBeGreaterThanOrEqual(30);
    expect(videoSamples[0].isKeyframe).toBe(true);
    expect(ready!.audioTrack?.codec).toBe('mp4a.40.2');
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

  it('supports legacy CodecID=12 FLV tags', () => {
    // Build synthetic legacy CodecID=12 FLV: header + seq header tag + coded frame tag
    const hvcC = new Uint8Array(23);
    hvcC[0] = 1;
    hvcC[1] = 1;
    hvcC[12] = 93;
    hvcC[21] = 0x03;

    const makeTag = (type: number, tsMs: number, payload: Uint8Array): Uint8Array => {
      const out = new Uint8Array(11 + payload.byteLength + 4);
      out[0] = type;
      out[1] = (payload.byteLength >> 16) & 0xff;
      out[2] = (payload.byteLength >> 8) & 0xff;
      out[3] = payload.byteLength & 0xff;
      out[4] = (tsMs >> 16) & 0xff;
      out[5] = (tsMs >> 8) & 0xff;
      out[6] = tsMs & 0xff;
      out[7] = (tsMs >>> 24) & 0xff;
      out.set(payload, 11);
      const prevSize = 11 + payload.byteLength;
      const tailOff = 11 + payload.byteLength;
      out[tailOff] = (prevSize >>> 24) & 0xff;
      out[tailOff + 1] = (prevSize >>> 16) & 0xff;
      out[tailOff + 2] = (prevSize >>> 8) & 0xff;
      out[tailOff + 3] = prevSize & 0xff;
      return out;
    };

    const header = new Uint8Array([0x46, 0x4c, 0x56, 0x01, 0x01, 0x00, 0x00, 0x00, 0x09, 0, 0, 0, 0]);
    const seqPayload = new Uint8Array(5 + hvcC.byteLength);
    seqPayload[0] = 0x1c; // keyframe, codecId 12
    seqPayload[1] = 0x00; // seq header
    seqPayload.set(hvcC, 5);

    const framePayload = new Uint8Array([0x1c, 0x01, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x02, 0x26, 0x01]);
    const tag1 = makeTag(9, 0, seqPayload);
    const tag2 = makeTag(9, 40, framePayload);

    const flv = new Uint8Array(header.length + tag1.length + tag2.length);
    flv.set(header, 0);
    flv.set(tag1, header.length);
    flv.set(tag2, header.length + tag1.length);

    let ready = null as DemuxerReadyInfo | null;
    const samples: DemuxedVideoSample[] = [];
    const demuxer = new FlvHevcDemuxer({
      onReady: (i) => {
        ready = i;
      },
      onVideoSamples: (s) => samples.push(...s),
      onAudioSamples: () => {},
      onError: (e) => {
        throw e;
      },
    });
    demuxer.appendBuffer(flv, 0);
    demuxer.flush();
    demuxer.destroy();

    expect(ready?.container).toBe('flv');
    expect(samples).toHaveLength(1);
    expect(samples[0].isKeyframe).toBe(true);
    expect(samples[0].dtsUs).toBe(40000);
    expect(samples[0].ptsUs).toBe(72000); // 40ms + 0x20 (32ms) CTS
  });
});
