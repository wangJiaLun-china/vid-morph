import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Mp4HevcDemuxer, type DemuxerReadyInfo } from '../src/core/demuxer/mp4-hevc-demuxer';
import type { DemuxedAudioSample, DemuxedVideoSample } from '../src/core/decoders/types';

const fixturesDir = path.resolve(process.cwd(), 'test-fixtures/generated');

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

/**
 * Insert a QuickTime `©xyz` box as a direct `udta` child. `moov` sits at the end of
 * `sample_hev1_moov_end.mp4`, so chunk offsets in `mdat` stay valid.
 */
function injectUdtaXyzBox(src: Uint8Array): Uint8Array {
  let pos = 0;
  let moovStart = -1;
  let moovSize = 0;
  while (pos + 8 <= src.byteLength) {
    const size = readU32(src, pos);
    const type = readFourCC(src, pos + 4);
    if (size < 8) {
      throw new Error(`Invalid box size at ${pos}`);
    }
    if (type === 'moov') {
      moovStart = pos;
      moovSize = size;
      break;
    }
    pos += size;
  }
  if (moovStart < 0) {
    throw new Error('moov box not found');
  }

  let child = moovStart + 8;
  const moovEnd = moovStart + moovSize;
  let udtaStart = -1;
  let udtaSize = 0;
  while (child + 8 <= moovEnd) {
    const size = readU32(src, child);
    const type = readFourCC(src, child + 4);
    if (size < 8) {
      throw new Error(`Invalid moov child size at ${child}`);
    }
    if (type === 'udta') {
      udtaStart = child;
      udtaSize = size;
      break;
    }
    child += size;
  }
  if (udtaStart < 0) {
    throw new Error('udta box not found');
  }

  const xyzPayload = new Uint8Array([
    0x00, 0x0a, 0x15, 0xc7, 0x2b, 0x30, 0x30, 0x2e, 0x30, 0x30, 0x30, 0x30, 0x2b, 0x30, 0x30, 0x30,
    0x2e, 0x30, 0x30, 0x30, 0x30, 0x2f,
  ]);
  const xyzBox = new Uint8Array(8 + xyzPayload.byteLength);
  writeU32(xyzBox, 0, xyzBox.byteLength);
  xyzBox.set([0xa9, 0x78, 0x79, 0x7a], 4); // '©xyz'
  xyzBox.set(xyzPayload, 8);

  const insertAt = udtaStart + udtaSize;
  const out = new Uint8Array(src.byteLength + xyzBox.byteLength);
  out.set(src.subarray(0, insertAt), 0);
  out.set(xyzBox, insertAt);
  out.set(src.subarray(insertAt), insertAt + xyzBox.byteLength);
  writeU32(out, udtaStart, udtaSize + xyzBox.byteLength);
  writeU32(out, moovStart, moovSize + xyzBox.byteLength);
  return out;
}

function demuxBytes(bytes: Uint8Array, label: string): {
  ready: DemuxerReadyInfo;
  videoSamples: DemuxedVideoSample[];
  audioSamples: DemuxedAudioSample[];
} {
  let ready: DemuxerReadyInfo | null = null;
  const videoSamples: DemuxedVideoSample[] = [];
  const audioSamples: DemuxedAudioSample[] = [];

  const demuxer = new Mp4HevcDemuxer({
    onReady: (info) => {
      ready = info;
    },
    onVideoSamples: (samples) => videoSamples.push(...samples),
    onAudioSamples: (samples) => audioSamples.push(...samples),
    onError: (err) => {
      throw err;
    },
  });

  // Feed in chunks to exercise streaming / moov-at-end offset stepping
  let offset = 0;
  const step = 16384;
  while (offset < bytes.byteLength) {
    const end = Math.min(offset + step, bytes.byteLength);
    const next = demuxer.appendBuffer(bytes.subarray(offset, end), offset);
    if (next !== undefined && next >= 0 && next < bytes.byteLength) {
      offset = next;
    } else {
      offset = end;
    }
  }
  demuxer.flush();
  demuxer.destroy();

  if (!ready) {
    throw new Error(`Demuxer did not fire onReady for ${label}`);
  }
  return { ready, videoSamples, audioSamples };
}

function demuxAll(fileName: string): {
  ready: DemuxerReadyInfo;
  videoSamples: DemuxedVideoSample[];
  audioSamples: DemuxedAudioSample[];
} {
  const bytes = new Uint8Array(fs.readFileSync(path.join(fixturesDir, fileName)));
  return demuxBytes(bytes, fileName);
}

describe('Mp4HevcDemuxer', () => {
  it('demuxes hvc1 faststart MP4 with hvcC and AAC esds', () => {
    const { ready, videoSamples, audioSamples } = demuxAll('sample_hvc1_faststart.mp4');
    expect(ready.videoTrack.codecTag).toBe('hvc1');
    expect(ready.videoTrack.width).toBe(320);
    expect(ready.videoTrack.height).toBe(180);
    expect(ready.videoTrack.hvcCBytes[0]).toBe(1);
    expect(ready.videoTrack.parsedHvcC.paramSets.length).toBeGreaterThanOrEqual(3);
    expect(videoSamples.length).toBeGreaterThanOrEqual(40);
    expect(videoSamples[0].isKeyframe).toBe(true);
    expect(ready.audioTrack?.codec).toContain('mp4a');
    expect(audioSamples.length).toBeGreaterThan(0);
  });

  it('demuxes hev1 moov-at-end MP4 with B-frames', () => {
    const { ready, videoSamples } = demuxAll('sample_hev1_moov_end.mp4');
    expect(ready.videoTrack.codecTag).toBe('hev1');
    expect(ready.videoTrack.width).toBe(320);
    expect(ready.videoTrack.height).toBe(180);
    expect(videoSamples.length).toBeGreaterThanOrEqual(40);
    // Verify B-frame PTS differs from DTS on at least one sample
    const hasReordered = videoSamples.some((s) => s.ptsUs !== s.dtsUs);
    expect(hasReordered).toBe(true);
  });

  it('demuxes QuickTime .mov H.265 file', () => {
    const { ready, videoSamples } = demuxAll('sample_hevc.mov');
    expect(ready.videoTrack.width).toBe(320);
    expect(ready.videoTrack.height).toBe(180);
    expect(videoSamples.length).toBeGreaterThanOrEqual(30);
  });

  it('demuxes mp42/isom MP4 whose udta contains QuickTime ©xyz box', () => {
    const orig = new Uint8Array(
      fs.readFileSync(path.join(fixturesDir, 'sample_hev1_moov_end.mp4')),
    );
    const bytes = injectUdtaXyzBox(orig);
    const { ready, videoSamples } = demuxBytes(bytes, 'sample_hev1_moov_end+©xyz.mp4');
    expect(ready.videoTrack.codecTag).toBe('hev1');
    expect(ready.videoTrack.width).toBe(320);
    expect(ready.videoTrack.height).toBe(180);
    expect(videoSamples.length).toBeGreaterThanOrEqual(40);
    expect(videoSamples[0].isKeyframe).toBe(true);
  });
});
