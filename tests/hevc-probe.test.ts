import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeMediaBuffer, probeMp4Buffer, probeTailBuffer } from '../src/core/probe/hevc-probe';

const fixturesDir = path.resolve(process.cwd(), 'test-fixtures/generated');

function readFixture(name: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(path.join(fixturesDir, name)));
}

describe('hevc-probe', () => {
  it('detects hvc1 faststart MP4 from initial 64KB chunk', () => {
    const data = readFixture('sample_hvc1_faststart.mp4');
    const res = probeMp4Buffer(data.subarray(0, 65536), 0);
    expect(res.isMp4OrMov).toBe(true);
    expect(res.isHevc).toBe(true);
    expect(res.codecTag).toBe('hvc1');
  });

  it('detects moov-at-end hev1 MP4 via needsTailRange + probeTailBuffer', () => {
    const data = readFixture('sample_hev1_moov_end.mp4');
    // Force partial head chunk smaller than file size so moov at tail is omitted
    const head = data.subarray(0, 16384);
    const headRes = probeMp4Buffer(head, 0);
    expect(headRes.isMp4OrMov).toBe(true);
    expect(headRes.isHevc).toBe(false);
    expect(headRes.needsTailRange).toBe(true);

    const tailStart = headRes.moovOffset ?? Math.max(0, data.length - 32768);
    const tailRes = probeTailBuffer(data.subarray(tailStart));
    expect(tailRes.isMp4OrMov).toBe(true);
    expect(tailRes.isHevc).toBe(true);
    expect(tailRes.codecTag).toBe('hev1');
  });

  it('detects 10-bit HEVC MP4', () => {
    const data = readFixture('sample_hevc_10bit.mp4');
    const res = probeMp4Buffer(data, 0);
    expect(res.isMp4OrMov).toBe(true);
    expect(res.isHevc).toBe(true);
    expect(res.codecTag).toBe('hvc1');
  });

  it('detects QuickTime .mov H.265 container', () => {
    const data = readFixture('sample_hevc.mov');
    const res = probeMp4Buffer(data, 0);
    expect(res.isMp4OrMov).toBe(true);
    expect(res.isHevc).toBe(true);
    expect(res.codecTag).toBe('hvc1');
  });

  it('does NOT flag H.264 control MP4 as HEVC', () => {
    const data = readFixture('sample_h264_control.mp4');
    const res = probeMp4Buffer(data, 0);
    expect(res.isMp4OrMov).toBe(true);
    expect(res.isHevc).toBe(false);
  });

  it('ignores fake hvc1 ASCII inside mdat payload', () => {
    // Construct minimal ftyp + mdat containing "hvc1" bytes + empty moov
    const ftyp = new Uint8Array([
      0, 0, 0, 20, // size 20
      0x66, 0x74, 0x79, 0x70, // 'ftyp'
      0x69, 0x73, 0x6f, 0x6d, // 'isom'
      0, 0, 0, 0,
      0x69, 0x73, 0x6f, 0x6d,
    ]);
    const mdat = new Uint8Array([
      0, 0, 0, 16, // size 16
      0x6d, 0x64, 0x61, 0x74, // 'mdat'
      0x68, 0x76, 0x63, 0x31, // 'hvc1' inside payload!
      0x68, 0x65, 0x76, 0x31, // 'hev1' inside payload!
    ]);
    const moov = new Uint8Array([
      0, 0, 0, 8,
      0x6d, 0x6f, 0x6f, 0x76,
    ]);
    const combined = new Uint8Array(ftyp.length + mdat.length + moov.length);
    combined.set(ftyp, 0);
    combined.set(mdat, ftyp.length);
    combined.set(moov, ftyp.length + mdat.length);

    const res = probeMp4Buffer(combined, 0);
    expect(res.isMp4OrMov).toBe(true);
    expect(res.isHevc).toBe(false);
  });

  it('detects MKV HEVC container', () => {
    const data = readFixture('sample_hevc.mkv');
    const res = probeMediaBuffer(data.subarray(0, 65536), 'sample_hevc.mkv');
    expect(res.container).toBe('mkv');
    expect(res.isHevc).toBe(true);
  });

  it('detects Enhanced FLV HEVC container', () => {
    const data = readFixture('sample_hevc.flv');
    const res = probeMediaBuffer(data.subarray(0, 65536), 'sample_hevc.flv');
    expect(res.container).toBe('flv');
    expect(res.isHevc).toBe(true);
  });

  it('detects legacy FLV CodecID=12 HEVC tag', () => {
    // Minimal FLV header (9B) + PrevTagSize(4B) + Video Tag Header(11B) + 2B payload (keyframe=1, codecId=12) + PrevTagSize(4B)
    const flv = new Uint8Array(9 + 4 + 11 + 5 + 4);
    flv.set([0x46, 0x4c, 0x56, 0x01, 0x01, 0x00, 0x00, 0x00, 0x09], 0);
    flv[13] = 9; // video tag
    flv[16] = 5; // dataSize = 5
    flv[24] = 0x1c; // frameType=1 (keyframe), codecId=12 (HEVC)
    flv[25] = 0x00; // seq header
    const res = probeMediaBuffer(flv, 'legacy.flv');
    expect(res.container).toBe('flv');
    expect(res.isHevc).toBe(true);
  });

  it('detects MPEG-TS HEVC stream (stream_type 0x24)', () => {
    const data = readFixture('sample_hevc.ts');
    const res = probeMediaBuffer(data.subarray(0, 65536), 'sample_hevc.ts');
    expect(res.container).toBe('ts');
    expect(res.isHevc).toBe(true);
  });

  it('detects HLS manifest with hvc1 CODECS and requests segment probe when CODECS absent', () => {
    const masterWithCodecs = new TextEncoder().encode(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="hvc1.1.6.L93.B0,mp4a.40.2"\nstream.m3u8\n',
    );
    const res1 = probeMediaBuffer(masterWithCodecs, 'https://example.com/master.m3u8');
    expect(res1.container).toBe('hls');
    expect(res1.isHevc).toBe(true);

    const mediaPlaylist = fs.readFileSync(path.join(fixturesDir, 'hls_ts/index.m3u8'));
    const res2 = probeMediaBuffer(new Uint8Array(mediaPlaylist), 'https://example.com/hls_ts/index.m3u8');
    expect(res2.container).toBe('hls');
    expect(res2.needsSegmentProbe).toBe(true);
    expect(res2.firstSegmentUri).toBe('seg_000.ts');
  });
});
