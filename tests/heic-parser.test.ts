import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isHeicBuffer, parseHeic } from '../src/core/heic/heic-parser';

const fixturesDir = path.resolve(process.cwd(), 'test-fixtures/generated');

function makeSyntheticFtyp(major: string, compat: string[]): Uint8Array {
  const size = 16 + compat.length * 4;
  const buf = new Uint8Array(size);
  buf[0] = (size >>> 24) & 0xff;
  buf[1] = (size >>> 16) & 0xff;
  buf[2] = (size >>> 8) & 0xff;
  buf[3] = size & 0xff;
  buf.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
  for (let i = 0; i < 4; i++) buf[8 + i] = major.charCodeAt(i);
  compat.forEach((b, idx) => {
    for (let i = 0; i < 4; i++) buf[16 + idx * 4 + i] = b.charCodeAt(i);
  });
  return buf;
}

describe('HEIC Parser', () => {
  it('identifies HEIC/HEIF headers and rejects PNG, MP4 video, and AVIF', () => {
    const single = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_single.heic')));
    const grid = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_grid.heic')));
    const rotated = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_rotated.heic')));
    const png = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_control.png')));
    const mp4 = new Uint8Array(
      fs.readFileSync(path.join(fixturesDir, 'sample_hvc1_faststart.mp4')).subarray(0, 64),
    );

    expect(isHeicBuffer(single)).toBe(true);
    expect(isHeicBuffer(grid)).toBe(true);
    expect(isHeicBuffer(rotated)).toBe(true);
    expect(isHeicBuffer(png)).toBe(false);
    expect(isHeicBuffer(mp4)).toBe(false);

    // AVIF often lists mif1 in compatible_brands alongside avif -> must NOT be treated as HEIC
    const avifWithMif1 = makeSyntheticFtyp('avif', ['avif', 'mif1', 'miaf']);
    expect(isHeicBuffer(avifWithMif1)).toBe(false);

    // Structural HEIF without AVIF -> accepted
    const heifMif1 = makeSyntheticFtyp('mif1', ['mif1', 'heic']);
    expect(isHeicBuffer(heifMif1)).toBe(true);
  });

  it('parses single-tile, multi-tile grid, and rotated HEIC fixtures cleanly', () => {
    const single = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_single.heic')));
    const parsedSingle = parseHeic(single);
    expect(parsedSingle.outputWidth).toBe(320);
    expect(parsedSingle.outputHeight).toBe(240);
    expect(parsedSingle.tiles.length).toBeGreaterThanOrEqual(1);
    expect(parsedSingle.codec).toMatch(/^hvc1\./);
    expect(parsedSingle.tiles[0].data.byteLength).toBeGreaterThan(100);
    expect(parsedSingle.tiles[0].hvcCBytes.byteLength).toBeGreaterThanOrEqual(23);

    const grid = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_grid.heic')));
    const parsedGrid = parseHeic(grid);
    expect(parsedGrid.outputWidth).toBe(1600);
    expect(parsedGrid.outputHeight).toBe(1200);
    expect(parsedGrid.tiles.length).toBe(parsedGrid.cols * parsedGrid.rows);
    expect(parsedGrid.tiles.length).toBeGreaterThanOrEqual(1);
    for (const t of parsedGrid.tiles) {
      expect(t.data.byteLength).toBeGreaterThan(20);
      expect(t.parsedHvcC.nalLengthSize).toBe(4);
    }

    const rotated = new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'sample_rotated.heic')));
    const parsedRot = parseHeic(rotated);
    expect(parsedRot.tiles.length).toBeGreaterThanOrEqual(1);
    // sips -r 90 either rotates pixels (240x320) or attaches irot transform
    const hasRotatedDims = parsedRot.outputWidth === 240 && parsedRot.outputHeight === 320;
    const hasIrot = parsedRot.transforms.some((t) => t.type === 'irot');
    expect(hasRotatedDims || hasIrot).toBe(true);
  });
});
