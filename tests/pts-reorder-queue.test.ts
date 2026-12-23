import { describe, expect, it } from 'vitest';
import { PtsReorderQueue } from '../src/core/decoders/pts-reorder-queue';

describe('PtsReorderQueue', () => {
  it('reorders B-frame DTS inputs into ascending PTS display order within a GOP', () => {
    const q = new PtsReorderQueue();
    // Typical B-frame decode order: I(0), P(300), B(100), B(200)
    q.push(0, 33333, true);
    q.push(300, 33333, false);
    q.push(100, 33333, false);
    q.push(200, 33333, false);

    // Second GOP
    q.push(400, 33333, true);
    q.push(600, 33333, false);
    q.push(500, 33333, false);

    const out: number[] = [];
    while (q.size > 0) {
      out.push(q.popNext()!.ptsUs);
    }
    expect(out).toEqual([0, 100, 200, 300, 400, 500, 600]);
  });

  it('discards suppressed pictures without shifting subsequent frame timestamps', () => {
    const q = new PtsReorderQueue();
    q.push(0, 33333, true);
    q.push(100, 33333, false);
    q.push(200, 33333, false);

    q.discardSuppressed(1);
    expect(q.popNext()?.ptsUs).toBe(100);
    expect(q.popNext()?.ptsUs).toBe(200);
    expect(q.popNext()).toBeNull();
  });

  it('clears state on reset', () => {
    const q = new PtsReorderQueue();
    q.push(100, 33333, true);
    q.reset();
    expect(q.size).toBe(0);
    expect(q.popNext()).toBeNull();
  });
});
