import type { ActiveDecoderKind } from '../../shared/types';
import { convertHvccSampleToAnnexB } from '../demuxer/hevc-nal-converter';
import type {
  HevcWorkerRequest,
  HevcWorkerResponse,
  SerializedYuvFrame,
} from '../../workers/hevc-wasm.worker';
import { PtsReorderQueue } from './pts-reorder-queue';
import type {
  DemuxedVideoSample,
  HevcDecoderCallbacks,
  HevcVideoDecoderAdapter,
  HevcVideoTrackMeta,
} from './types';

function resolveWasmUrls(): { wasmUrl: string; wasmBinaryUrl: string } {
  if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
    return {
      wasmUrl: chrome.runtime.getURL('wasm/hevc-decode.js'),
      wasmBinaryUrl: chrome.runtime.getURL('wasm/hevc-decode.wasm'),
    };
  }
  return {
    wasmUrl: new URL('/wasm/hevc-decode.js', import.meta.url).href,
    wasmBinaryUrl: new URL('/wasm/hevc-decode.wasm', import.meta.url).href,
  };
}

export class WasmHevcDecoder implements HevcVideoDecoderAdapter {
  readonly activeKind: ActiveDecoderKind = 'wasm';
  private worker: Worker | null = null;
  private track: HevcVideoTrackMeta | null = null;
  private callbacks: HevcDecoderCallbacks | null = null;
  private ptsQueue = new PtsReorderQueue();
  private nextReqId = 1;
  private pendingFrames = 0;
  private closed = false;
  private epoch = 0;
  private pendingRequests = new Map<
    number,
    { resolve: (res: HevcWorkerResponse) => void; reject: (err: Error) => void }
  >();
  private inFlightDecodeCount = 0;
  private sawKeyframe = false;

  async init(track: HevcVideoTrackMeta, callbacks: HevcDecoderCallbacks): Promise<void> {
    this.track = track;
    this.callbacks = callbacks;
    this.closed = false;
    this.sawKeyframe = false;
    this.ptsQueue.reset();

    this.worker = new Worker(new URL('../../workers/hevc-wasm.worker.ts', import.meta.url), {
      type: 'module',
    });

    this.worker.onmessage = (event: MessageEvent<HevcWorkerResponse>) => {
      const msg = event.data;
      const pending = this.pendingRequests.get(msg.reqId);
      if (pending) {
        this.pendingRequests.delete(msg.reqId);
        if (msg.type === 'error') {
          pending.reject(new Error(msg.message));
        } else {
          pending.resolve(msg);
        }
      }
    };

    this.worker.onerror = (event: ErrorEvent) => {
      if (!this.closed) {
        this.callbacks?.onError(new Error(event.message || 'HEVC WASM worker crashed'));
      }
    };

    const { wasmUrl, wasmBinaryUrl } = resolveWasmUrls();
    await this.sendRequest({
      type: 'init',
      reqId: this.nextReqId++,
      wasmUrl,
      wasmBinaryUrl,
    });
  }

  private sendRequest(
    req: HevcWorkerRequest,
    transfer?: Transferable[],
  ): Promise<HevcWorkerResponse> {
    if (!this.worker || this.closed) {
      return Promise.reject(new Error('WasmHevcDecoder is closed'));
    }
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(req.reqId, { resolve, reject });
      if (transfer && transfer.length > 0) {
        this.worker!.postMessage(req, transfer);
      } else {
        this.worker!.postMessage(req);
      }
    });
  }

  decode(sample: DemuxedVideoSample): void {
    if (this.closed || !this.track || !this.worker) return;

    // Wait for first keyframe after init/reset so DPB starts clean
    if (!this.sawKeyframe) {
      if (!sample.isKeyframe) return;
      this.sawKeyframe = true;
    }

    const annexB = convertHvccSampleToAnnexB(
      sample.data,
      this.track.parsedHvcC.nalLengthSize,
      this.track.parsedHvcC.paramSets,
      sample.isKeyframe,
    );

    this.ptsQueue.push(sample.ptsUs, sample.durationUs, sample.isKeyframe);
    this.inFlightDecodeCount++;
    const currentEpoch = this.epoch;
    const transferBuf = annexB.buffer.slice(
      annexB.byteOffset,
      annexB.byteOffset + annexB.byteLength,
    ) as ArrayBuffer;

    this.sendRequest(
      {
        type: 'decode',
        reqId: this.nextReqId++,
        data: transferBuf,
      },
      [transferBuf],
    )
      .then((res) => {
        this.inFlightDecodeCount = Math.max(0, this.inFlightDecodeCount - 1);
        if (this.closed || currentEpoch !== this.epoch) return;
        if (res.type === 'frames') {
          this.emitWorkerFrames(res.frames, res.suppressedCount);
        }
      })
      .catch((err) => {
        this.inFlightDecodeCount = Math.max(0, this.inFlightDecodeCount - 1);
        if (!this.closed && currentEpoch === this.epoch) {
          this.callbacks?.onError(err instanceof Error ? err : new Error(String(err)));
        }
      });
  }

  private emitWorkerFrames(frames: SerializedYuvFrame[], suppressedCount: number): void {
    if (suppressedCount > 0) {
      this.ptsQueue.discardSuppressed(suppressedCount);
    }
    for (const f of frames) {
      const ts = this.ptsQueue.popNext();
      const ptsUs = ts?.ptsUs ?? 0;
      const durationUs = ts?.durationUs ?? 33333;

      const y = f.bitDepth === 8 ? new Uint8Array(f.y) : new Uint16Array(f.y);
      const cb = f.bitDepth === 8 ? new Uint8Array(f.cb) : new Uint16Array(f.cb);
      const cr = f.bitDepth === 8 ? new Uint8Array(f.cr) : new Uint16Array(f.cr);

      this.pendingFrames++;
      let freed = false;
      this.callbacks?.onFrame({
        kind: 'yuv',
        y,
        cb,
        cr,
        width: f.width,
        height: f.height,
        chromaWidth: f.chromaWidth,
        chromaHeight: f.chromaHeight,
        bitDepth: f.bitDepth,
        ptsUs,
        durationUs,
        close: () => {
          if (!freed) {
            freed = true;
            this.pendingFrames = Math.max(0, this.pendingFrames - 1);
          }
        },
      });
    }
  }

  async flush(): Promise<void> {
    if (this.closed || !this.worker) return;
    const currentEpoch = this.epoch;
    const res = await this.sendRequest({ type: 'flush', reqId: this.nextReqId++ });
    if (this.closed || currentEpoch !== this.epoch) return;
    if (res.type === 'frames') {
      this.emitWorkerFrames(res.frames, res.suppressedCount);
    }
  }

  async reset(): Promise<void> {
    if (this.closed || !this.worker) return;
    this.epoch++;
    this.ptsQueue.reset();
    this.inFlightDecodeCount = 0;
    this.sawKeyframe = false;
    const { wasmUrl, wasmBinaryUrl } = resolveWasmUrls();
    await this.sendRequest({
      type: 'reset',
      reqId: this.nextReqId++,
      wasmUrl,
      wasmBinaryUrl,
    });
  }

  getQueueSize(): number {
    return this.inFlightDecodeCount + Math.floor(this.pendingFrames / 2);
  }

  close(): void {
    this.closed = true;
    this.epoch++;
    this.ptsQueue.reset();
    for (const entry of this.pendingRequests.values()) {
      entry.reject(new Error('WasmHevcDecoder closed'));
    }
    this.pendingRequests.clear();
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate error
      }
      this.worker = null;
    }
  }
}
