interface TimestampItem {
  ptsUs: number;
  durationUs: number;
}

/**
 * Maps DTS-ordered HEVC access units to display-ordered output frames.
 * Maintains ascending PTS order per GOP segment (opened on keyframes) so
 * B-frame reordering and suppressed pictures (`PicOutputFlag=0`) stay aligned.
 */
export class PtsReorderQueue {
  private segments: TimestampItem[][] = [];

  push(ptsUs: number, durationUs: number, isKeyframe: boolean): void {
    if (isKeyframe || this.segments.length === 0) {
      this.segments.push([]);
    }
    const seg = this.segments[this.segments.length - 1];
    const item: TimestampItem = { ptsUs, durationUs };

    // Insert sorted by ptsUs ascending within this GOP segment
    let idx = seg.length;
    while (idx > 0 && seg[idx - 1].ptsUs > ptsUs) {
      idx--;
    }
    seg.splice(idx, 0, item);
  }

  discardSuppressed(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.segments.length > 0) {
      const seg = this.segments[0];
      if (seg.length === 0) {
        this.segments.shift();
        continue;
      }
      seg.shift();
      remaining--;
      if (seg.length === 0 && this.segments.length > 1) {
        this.segments.shift();
      }
    }
  }

  popNext(): TimestampItem | null {
    while (this.segments.length > 0) {
      const seg = this.segments[0];
      if (seg.length === 0) {
        this.segments.shift();
        continue;
      }
      const next = seg.shift()!;
      if (seg.length === 0 && this.segments.length > 1) {
        this.segments.shift();
      }
      return next;
    }
    return null;
  }

  get size(): number {
    let total = 0;
    for (const seg of this.segments) {
      total += seg.length;
    }
    return total;
  }

  reset(): void {
    this.segments = [];
  }
}
