import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HEVCDecoder } from '@hevcjs/core/decoder';
import {
  decodeHeicTilesWithRawWasm,
  type RawHevcDecoderLike,
} from '../src/core/heic/heic-decoder';
import { parseHeic } from '../src/core/heic/heic-parser';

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

describe('HEIC WASM Decoder Integration', () => {
  it('decodes single-frame and multi-tile grid HEIC fixtures into non-empty RGBA pixels', async () => {
    ensureGlobalHevcModule();
    const createRaw = async (): Promise<RawHevcDecoderLike> =>
      HEVCDecoder.create({ wasmBinaryUrl: wasmBinPath });

    const singleBytes = new Uint8Array(
      fs.readFileSync(path.join(fixturesDir, 'sample_single.heic')),
    );
    const parsedSingle = parseHeic(singleBytes);
    const singleDecoded = await decodeHeicTilesWithRawWasm(parsedSingle, createRaw);

    expect(singleDecoded.width).toBe(320);
    expect(singleDecoded.height).toBe(240);
    expect(singleDecoded.rgba.byteLength).toBe(320 * 240 * 4);
    expect(singleDecoded.rgba[3]).toBe(255);
    expect(singleDecoded.rgba.some((v, idx) => idx % 4 !== 3 && v > 0)).toBe(true);

    const gridBytes = new Uint8Array(
      fs.readFileSync(path.join(fixturesDir, 'sample_grid.heic')),
    );
    const parsedGrid = parseHeic(gridBytes);
    const gridDecoded = await decodeHeicTilesWithRawWasm(parsedGrid, createRaw);

    expect(gridDecoded.width).toBe(1600);
    expect(gridDecoded.height).toBe(1200);
    expect(gridDecoded.rgba.byteLength).toBe(1600 * 1200 * 4);
    // Check bottom-right corner pixel (verifies last tile / stitching coverage)
    const lastAlphaIdx = (1600 * 1200 - 1) * 4 + 3;
    expect(gridDecoded.rgba[lastAlphaIdx]).toBe(255);
  });
});
