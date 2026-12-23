import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bootstrapMp4MoovIfNeeded } from '../src/core/demuxer/mp4-box-bootstrap';
import { Mp4HevcDemuxer, type DemuxerReadyInfo } from '../src/core/demuxer/mp4-hevc-demuxer';
import type { DemuxedVideoSample } from '../src/core/decoders/types';
import { FileMediaLoader } from '../src/core/loader/media-loader';
import { probeMp4Buffer } from '../src/core/probe/hevc-probe';

const fixturesDir = path.resolve(process.cwd(), 'test-fixtures/generated');

/**
 * Insert a 400KB `free` box right after `ftyp` in `sample_hev1_moov_end.mp4` and shift `stco` chunk
 * offsets inside `moov` accordingly so the resulting MP4 mirrors real Android/OPPO camera recordings.
 */
function buildLargeFreeMoovAtEndMp4(): Uint8Array {
  const orig = new Uint8Array(
    fs.readFileSync(path.join(fixturesDir, 'sample_hev1_moov_end.mp4')),
  );
  const ftypSize =
    ((orig[0] << 24) | (orig[1] << 16) | (orig[2] << 8) | orig[3]) >>> 0;

  const freeSize = 400_000;
  const freeBox = new Uint8Array(freeSize);
  const dvFree = new DataView(freeBox.buffer);
  dvFree.setUint32(0, freeSize, false);
  freeBox.set([0x66, 0x72, 0x65, 0x65], 4); // 'free'

  const out = new Uint8Array(orig.length + freeSize);
  out.set(orig.subarray(0, ftypSize), 0);
  out.set(freeBox, ftypSize);
  out.set(orig.subarray(ftypSize), ftypSize + freeSize);

  // Patch every `stco` box in the shifted tail by +freeSize
  const dvOut = new DataView(out.buffer);
  for (let i = ftypSize + freeSize; i <= out.length - 16; i++) {
    if (
      out[i + 4] === 0x73 &&
      out[i + 5] === 0x74 &&
      out[i + 6] === 0x63 &&
      out[i + 7] === 0x6f
    ) {
      const boxSize = dvOut.getUint32(i, false);
      const count = dvOut.getUint32(i + 12, false);
      if (boxSize === 16 + count * 4) {
        for (let j = 0; j < count; j++) {
          const entryOff = i + 16 + j * 4;
          dvOut.setUint32(entryOff, dvOut.getUint32(entryOff, false) + freeSize, false);
        }
      }
    }
  }
  return out;
}

describe('MP4 large free + moov-at-end probe and bootstrap', () => {
  it('hops across large free + mdat in probeMp4Buffer and bootstraps MP4Box without stalling', async () => {
    const mp4Bytes = buildLargeFreeMoovAtEndMp4();

    // 1. Multi-hop probe from 64KB initial chunk
    const hop0 = probeMp4Buffer(mp4Bytes.subarray(0, 65536), 0);
    expect(hop0.isMp4OrMov).toBe(true);
    expect(hop0.isHevc).toBe(false);
    expect(hop0.needsTailRange).toBe(true);
    expect(hop0.moovOffset).toBeGreaterThan(65536);

    const hop1 = probeMp4Buffer(
      mp4Bytes.subarray(hop0.moovOffset!, hop0.moovOffset! + 32768),
      hop0.moovOffset!,
    );
    expect(hop1.needsTailRange).toBe(true);
    expect(hop1.moovOffset).toBeGreaterThan(hop0.moovOffset!);

    const hop2 = probeMp4Buffer(
      mp4Bytes.subarray(hop1.moovOffset!, hop1.moovOffset! + 32768),
      hop1.moovOffset!,
    );
    expect(hop2.isHevc).toBe(true);
    expect(hop2.codecTag).toBe('hev1');

    // 2. Bootstrap + Demux via FileMediaLoader
    const loader = new FileMediaLoader(new Blob([mp4Bytes as Uint8Array<ArrayBuffer>]));
    const openInfo = await loader.open();
    const headChunk = await loader.readRange(0, 65536);

    let ready = null as DemuxerReadyInfo | null;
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

    const bs = await bootstrapMp4MoovIfNeeded(loader, headChunk, demuxer, openInfo.size);
    expect(bs.bootstrapped).toBe(true);
    expect(ready).not.toBeNull();
    expect(ready!.videoTrack.width).toBe(320);
    expect(ready!.videoTrack.height).toBe(180);

    // Feed remaining mdat chunks from bs.nextOffset
    let offset = bs.nextOffset;
    while (offset < mp4Bytes.length) {
      const chunk = await loader.readRange(offset, 65536);
      if (chunk.data.byteLength === 0) break;
      demuxer.appendBuffer(chunk.data, chunk.offset);
      offset += chunk.data.byteLength;
    }
    demuxer.flush();
    demuxer.destroy();

    expect(samples.length).toBeGreaterThanOrEqual(40);
    expect(samples[0].isKeyframe).toBe(true);
  });
});
