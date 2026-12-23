import type { BlobPortRequest, BlobPortResponse } from '../../shared/types';

export interface MediaOpenInfo {
  size: number | null;
  supportsRange: boolean;
}

export interface MediaChunk {
  data: Uint8Array;
  offset: number;
  totalSize: number | null;
  eof: boolean;
}

export interface MediaSourceAdapter {
  open(): Promise<MediaOpenInfo>;
  readRange(start: number, length: number, signal?: AbortSignal): Promise<MediaChunk>;
  close(): void;
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  // e.g. "bytes 0-524287/12345678" or "bytes 0-100/*"
  const slashIdx = header.lastIndexOf('/');
  if (slashIdx < 0) return null;
  const tail = header.slice(slashIdx + 1).trim();
  if (tail === '*') return null;
  const total = Number(tail);
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/**
 * HTTP Range media loader with automatic fallback to full-stream buffering
 * when the origin returns 200 OK instead of 206 Partial Content.
 */
export class RangeHttpLoader implements MediaSourceAdapter {
  private readonly url: string;
  private totalSize: number | null = null;
  private supportsRange = true;
  private fullBuffer: Uint8Array | null = null;
  private fullDownloadPromise: Promise<Uint8Array> | null = null;
  private closed = false;

  constructor(url: string) {
    this.url = url;
  }

  async open(): Promise<MediaOpenInfo> {
    return { size: this.totalSize, supportsRange: this.supportsRange };
  }

  async readRange(start: number, length: number, signal?: AbortSignal): Promise<MediaChunk> {
    if (this.closed) {
      throw new Error('Media loader closed');
    }
    if (this.totalSize !== null && start >= this.totalSize) {
      return {
        data: new Uint8Array(0),
        offset: start,
        totalSize: this.totalSize,
        eof: true,
      };
    }

    if (this.fullBuffer) {
      return this.sliceFromFullBuffer(start, length);
    }
    if (this.fullDownloadPromise) {
      await this.fullDownloadPromise;
      return this.sliceFromFullBuffer(start, length);
    }

    const end =
      this.totalSize !== null
        ? Math.min(start + length - 1, this.totalSize - 1)
        : start + length - 1;

    const resp = await fetch(this.url, {
      credentials: 'include',
      headers: {
        Range: `bytes=${start}-${end}`,
      },
      signal,
    });

    if (resp.status === 206) {
      const contentRange = resp.headers.get('Content-Range');
      const parsedTotal = parseContentRangeTotal(contentRange);
      if (parsedTotal !== null) {
        this.totalSize = parsedTotal;
      }
      const buf = new Uint8Array(await resp.arrayBuffer());
      const eof =
        (this.totalSize !== null && start + buf.byteLength >= this.totalSize) ||
        buf.byteLength === 0;
      return {
        data: buf,
        offset: start,
        totalSize: this.totalSize,
        eof,
      };
    }

    if (resp.status === 416) {
      const parsedTotal = parseContentRangeTotal(resp.headers.get('Content-Range'));
      if (parsedTotal !== null) {
        this.totalSize = parsedTotal;
      }
      return {
        data: new Uint8Array(0),
        offset: start,
        totalSize: this.totalSize,
        eof: true,
      };
    }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} fetching ${this.url}`);
    }

    // Server returned 200 OK (no Range support): buffer whole body
    this.supportsRange = false;
    this.fullDownloadPromise = resp.arrayBuffer().then((ab) => {
      const full = new Uint8Array(ab);
      this.fullBuffer = full;
      this.totalSize = full.byteLength;
      return full;
    });
    await this.fullDownloadPromise;
    return this.sliceFromFullBuffer(start, length);
  }

  private sliceFromFullBuffer(start: number, length: number): MediaChunk {
    const full = this.fullBuffer!;
    const safeStart = Math.max(0, Math.min(start, full.byteLength));
    const safeEnd = Math.min(safeStart + length, full.byteLength);
    const slice = full.slice(safeStart, safeEnd);
    return {
      data: slice,
      offset: safeStart,
      totalSize: full.byteLength,
      eof: safeEnd >= full.byteLength,
    };
  }

  close(): void {
    this.closed = true;
    this.fullBuffer = null;
    this.fullDownloadPromise = null;
  }
}

/**
 * Local File / Blob slice reader with O(1) random access.
 */
export class FileMediaLoader implements MediaSourceAdapter {
  private readonly blob: Blob;

  constructor(blob: Blob) {
    this.blob = blob;
  }

  async open(): Promise<MediaOpenInfo> {
    return { size: this.blob.size, supportsRange: true };
  }

  async readRange(start: number, length: number): Promise<MediaChunk> {
    const total = this.blob.size;
    if (start >= total) {
      return { data: new Uint8Array(0), offset: start, totalSize: total, eof: true };
    }
    const end = Math.min(start + length, total);
    const ab = await this.blob.slice(start, end).arrayBuffer();
    return {
      data: new Uint8Array(ab),
      offset: start,
      totalSize: total,
      eof: end >= total,
    };
  }

  close(): void {
    // Nothing to dispose for Blob
  }
}

/**
 * Reads a same-origin `blob:` URL owned by the host page through a MessagePort
 * bridged from the content script.
 */
export class PortBlobLoader implements MediaSourceAdapter {
  private readonly port: MessagePort;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (res: BlobPortResponse) => void; reject: (err: Error) => void }
  >();

  constructor(port: MessagePort) {
    this.port = port;
    this.port.onmessage = (event: MessageEvent<BlobPortResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.type === 'ERROR') {
        entry.reject(new Error(msg.message));
      } else {
        entry.resolve(msg);
      }
    };
    this.port.start();
  }

  private request(req: BlobPortRequest): Promise<BlobPortResponse> {
    return new Promise((resolve, reject) => {
      this.pending.set(req.id, { resolve, reject });
      this.port.postMessage(req);
    });
  }

  async open(): Promise<MediaOpenInfo> {
    const res = await this.request({ type: 'OPEN', id: this.nextId++ });
    if (res.type !== 'OPEN_OK') {
      throw new Error('Unexpected response from blob port open');
    }
    return { size: res.size, supportsRange: true };
  }

  async readRange(start: number, length: number): Promise<MediaChunk> {
    const end = start + length;
    const res = await this.request({
      type: 'READ_RANGE',
      id: this.nextId++,
      start,
      end,
    });
    if (res.type !== 'READ_OK') {
      throw new Error('Unexpected response from blob port read');
    }
    const data = new Uint8Array(res.buffer);
    return {
      data,
      offset: start,
      totalSize: res.totalSize,
      eof: start + data.byteLength >= res.totalSize,
    };
  }

  close(): void {
    for (const entry of this.pending.values()) {
      entry.reject(new Error('PortBlobLoader closed'));
    }
    this.pending.clear();
    this.port.close();
  }
}
