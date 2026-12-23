import { describe, expect, it } from 'vitest';
import {
  buildWebCodecsConfigCandidates,
  convertHvccSampleToAnnexB,
  parseHvcC,
  sanitizeHvcC,
  stripParamSetsFromHvccSample,
} from '../src/core/demuxer/hevc-nal-converter';

function makeSyntheticHvcC(): Uint8Array {
  // Minimal valid hvcC with 1 VPS (type 32 -> 0x40), 1 SPS (type 33 -> 0x42), nalLengthSize = 4
  const vps = new Uint8Array([0x40, 0x01, 0x0c, 0x01]);
  const sps = new Uint8Array([0x42, 0x01, 0x01, 0x01, 0x60]);
  const buf = new Uint8Array(23 + 3 + 2 + vps.length + 3 + 2 + sps.length);
  buf[0] = 1; // configurationVersion
  buf[1] = 1; // general_profile_idc = 1 (Main)
  buf[12] = 93; // level 3.1
  buf[16] = 1; // chromaFormat 4:2:0
  buf[17] = 0; // bitDepthLumaMinus8 = 0 -> 8-bit
  buf[18] = 0; // bitDepthChromaMinus8 = 0 -> 8-bit
  buf[21] = 0x03; // lengthSizeMinusOne = 3 -> 4 bytes
  buf[22] = 2; // numOfArrays = 2

  let p = 23;
  // Array 0: VPS
  buf[p++] = 32;
  buf[p++] = 0;
  buf[p++] = 1;
  buf[p++] = 0;
  buf[p++] = vps.length;
  buf.set(vps, p);
  p += vps.length;

  // Array 1: SPS
  buf[p++] = 33;
  buf[p++] = 0;
  buf[p++] = 1;
  buf[p++] = 0;
  buf[p++] = sps.length;
  buf.set(sps, p);

  return buf;
}

describe('hevc-nal-converter', () => {
  it('parses hvcC configuration and parameter sets', () => {
    const hvcC = makeSyntheticHvcC();
    const parsed = parseHvcC(hvcC);
    expect(parsed.configurationVersion).toBe(1);
    expect(parsed.generalProfileIdc).toBe(1);
    expect(parsed.bitDepthLuma).toBe(8);
    expect(parsed.nalLengthSize).toBe(4);
    expect(parsed.paramSets).toHaveLength(2);
    expect(parsed.paramSets[0][0]).toBe(0x40);
    expect(parsed.paramSets[1][0]).toBe(0x42);
  });

  it('converts length-prefixed HVCC sample to Annex-B and avoids duplicating in-band hev1 param sets', () => {
    const hvcC = makeSyntheticHvcC();
    const parsed = parseHvcC(hvcC);

    // Sample that already includes in-band VPS (0x40...) + IDR slice (0x26, 0x01, 0xaf)
    const vpsNalu = new Uint8Array([0x40, 0x01, 0xaa, 0xbb]);
    const idrNalu = new Uint8Array([0x26, 0x01, 0xaf]);
    const sample = new Uint8Array(4 + vpsNalu.length + 4 + idrNalu.length);
    sample[3] = vpsNalu.length;
    sample.set(vpsNalu, 4);
    const secondOffset = 4 + vpsNalu.length;
    sample[secondOffset + 3] = idrNalu.length;
    sample.set(idrNalu, secondOffset + 4);

    const annexB = convertHvccSampleToAnnexB(
      sample,
      parsed.nalLengthSize,
      parsed.paramSets,
      true,
    );

    // Should inject SPS (0x42) before in-band VPS + IDR, but NOT duplicate VPS (0x40)
    // Expected NALUs: SPS (5B) + VPS (4B) + IDR (3B) => (4+5) + (4+4) + (4+3) = 24 bytes
    expect(annexB.byteLength).toBe(24);
    expect(Array.from(annexB.slice(0, 5))).toEqual([0, 0, 0, 1, 0x42]);
    expect(Array.from(annexB.slice(9, 14))).toEqual([0, 0, 0, 1, 0x40]);
    expect(Array.from(annexB.slice(17, 22))).toEqual([0, 0, 0, 1, 0x26]);
  });

  it('generates hvc1 fallback candidates for hev1 codec strings', () => {
    const hvcC = makeSyntheticHvcC();
    const candidates = buildWebCodecsConfigCandidates(
      { codec: 'hev1.1.6.L93.B0', codedWidth: 1920, codedHeight: 1080 },
      hvcC,
    );
    expect(candidates.map((c) => c.codec)).toEqual([
      'hev1.1.6.L93.B0',
      'hev1.1.6.L93.B0',
      'hvc1.1.6.L93.B0',
      'hvc1.1.6.L93.B0',
    ]);
  });

  it('deduplicates repeated parameter sets in hvcC while leaving clean hvcC unchanged', () => {
    const clean = makeSyntheticHvcC();
    expect(sanitizeHvcC(clean)).toBe(clean);

    // Build an hvcC with 2 identical VPS entries inside array 0
    const vps = new Uint8Array([0x40, 0x01, 0x0c, 0x01]);
    const dup = new Uint8Array(23 + 3 + (2 + vps.length) * 2);
    dup[0] = 1;
    dup[21] = 0x03;
    dup[22] = 1;
    dup[23] = 0x80 | 32;
    dup[24] = 0;
    dup[25] = 2;
    dup[27] = vps.length;
    dup.set(vps, 28);
    dup[28 + vps.length + 1] = vps.length;
    dup.set(vps, 28 + vps.length + 2);

    const sanitized = sanitizeHvcC(dup);
    const parsed = parseHvcC(sanitized);
    expect(parsed.paramSets).toHaveLength(1);
    expect(Array.from(parsed.paramSets[0])).toEqual(Array.from(vps));
  });

  it('strips in-band VPS/SPS/PPS/AUD from hvc1 samples while preserving VCL slice NALUs', () => {
    const vps = new Uint8Array([0x40, 0x01, 0xaa]);
    const sps = new Uint8Array([0x42, 0x01, 0xbb]);
    const idr = new Uint8Array([0x26, 0x01, 0xcc, 0xdd]);
    const sample = new Uint8Array(4 + vps.length + 4 + sps.length + 4 + idr.length);
    let p = 0;
    for (const n of [vps, sps, idr]) {
      sample[p + 3] = n.length;
      sample.set(n, p + 4);
      p += 4 + n.length;
    }

    const stripped = stripParamSetsFromHvccSample(sample, 4);
    expect(stripped.byteLength).toBe(4 + idr.length);
    expect(Array.from(stripped.slice(4))).toEqual(Array.from(idr));
  });
});
