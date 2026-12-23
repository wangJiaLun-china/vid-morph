import { HEVCDecoder, type HEVCFrame } from '@hevcjs/core/decoder';

export type WorkerInitMessage = {
  type: 'init';
  reqId: number;
  wasmUrl?: string;
  wasmBinaryUrl?: string;
};

export type WorkerDecodeMessage = {
  type: 'decode';
  reqId: number;
  data: ArrayBuffer;
};

export type WorkerFlushMessage = {
  type: 'flush';
  reqId: number;
};

export type WorkerResetMessage = {
  type: 'reset';
  reqId: number;
  wasmUrl?: string;
  wasmBinaryUrl?: string;
};

export type WorkerDestroyMessage = {
  type: 'destroy';
  reqId: number;
};

export type HevcWorkerRequest =
  | WorkerInitMessage
  | WorkerDecodeMessage
  | WorkerFlushMessage
  | WorkerResetMessage
  | WorkerDestroyMessage;

export interface SerializedYuvFrame {
  y: ArrayBuffer;
  cb: ArrayBuffer;
  cr: ArrayBuffer;
  width: number;
  height: number;
  chromaWidth: number;
  chromaHeight: number;
  bitDepth: 8 | 10;
  poc: number;
  cvsId: number;
}

export type HevcWorkerResponse =
  | { type: 'ready'; reqId: number }
  | { type: 'frames'; reqId: number; frames: SerializedYuvFrame[]; suppressedCount: number }
  | { type: 'reset_ok'; reqId: number }
  | { type: 'destroyed'; reqId: number }
  | { type: 'error'; reqId: number; message: string };

let decoder: HEVCDecoder | null = null;
let lastWasmUrl: string | undefined;
let lastWasmBinaryUrl: string | undefined;

function packUint8Plane(src: Uint16Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    out[i] = src[i] & 0xff;
  }
  return out;
}

function serializeFrames(frames: HEVCFrame[]): {
  serialized: SerializedYuvFrame[];
  transferables: Transferable[];
} {
  const serialized: SerializedYuvFrame[] = [];
  const transferables: Transferable[] = [];

  for (const frame of frames) {
    const bitDepth: 8 | 10 = frame.bitDepth > 8 ? 10 : 8;
    let yBuf: ArrayBuffer;
    let cbBuf: ArrayBuffer;
    let crBuf: ArrayBuffer;

    if (bitDepth === 8) {
      const y8 = packUint8Plane(frame.y);
      const cb8 = packUint8Plane(frame.cb);
      const cr8 = packUint8Plane(frame.cr);
      yBuf = y8.buffer as ArrayBuffer;
      cbBuf = cb8.buffer as ArrayBuffer;
      crBuf = cr8.buffer as ArrayBuffer;
    } else {
      const y16 = frame.y.slice();
      const cb16 = frame.cb.slice();
      const cr16 = frame.cr.slice();
      yBuf = y16.buffer as ArrayBuffer;
      cbBuf = cb16.buffer as ArrayBuffer;
      crBuf = cr16.buffer as ArrayBuffer;
    }

    serialized.push({
      y: yBuf,
      cb: cbBuf,
      cr: crBuf,
      width: frame.width,
      height: frame.height,
      chromaWidth: frame.chromaWidth,
      chromaHeight: frame.chromaHeight,
      bitDepth,
      poc: frame.poc,
      cvsId: frame.cvsId,
    });
    transferables.push(yBuf, cbBuf, crBuf);
  }

  return { serialized, transferables };
}

self.onmessage = async (event: MessageEvent<HevcWorkerRequest>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'init': {
        lastWasmUrl = msg.wasmUrl;
        lastWasmBinaryUrl = msg.wasmBinaryUrl;
        if (decoder) {
          decoder.destroy();
        }
        decoder = await HEVCDecoder.create({
          wasmUrl: lastWasmUrl,
          wasmBinaryUrl: lastWasmBinaryUrl,
        });
        self.postMessage({ type: 'ready', reqId: msg.reqId } satisfies HevcWorkerResponse);
        break;
      }
      case 'decode': {
        if (!decoder) {
          throw new Error('WASM decoder not initialized');
        }
        decoder.feed(new Uint8Array(msg.data));
        const drained = decoder.drain();
        const suppressed = decoder.takeSuppressedPictures();
        const { serialized, transferables } = serializeFrames(drained);
        self.postMessage(
          {
            type: 'frames',
            reqId: msg.reqId,
            frames: serialized,
            suppressedCount: suppressed.length,
          } satisfies HevcWorkerResponse,
          transferables,
        );
        break;
      }
      case 'flush': {
        if (!decoder) {
          self.postMessage({
            type: 'frames',
            reqId: msg.reqId,
            frames: [],
            suppressedCount: 0,
          } satisfies HevcWorkerResponse);
          return;
        }
        const flushed = decoder.flush();
        const suppressed = decoder.takeSuppressedPictures();
        const { serialized, transferables } = serializeFrames(flushed);
        self.postMessage(
          {
            type: 'frames',
            reqId: msg.reqId,
            frames: serialized,
            suppressedCount: suppressed.length,
          } satisfies HevcWorkerResponse,
          transferables,
        );
        break;
      }
      case 'reset': {
        if (decoder) {
          decoder.destroy();
        }
        decoder = await HEVCDecoder.create({
          wasmUrl: msg.wasmUrl ?? lastWasmUrl,
          wasmBinaryUrl: msg.wasmBinaryUrl ?? lastWasmBinaryUrl,
        });
        self.postMessage({ type: 'reset_ok', reqId: msg.reqId } satisfies HevcWorkerResponse);
        break;
      }
      case 'destroy': {
        if (decoder) {
          decoder.destroy();
          decoder = null;
        }
        self.postMessage({ type: 'destroyed', reqId: msg.reqId } satisfies HevcWorkerResponse);
        break;
      }
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      reqId: msg.reqId,
      message: err instanceof Error ? err.message : String(err),
    } satisfies HevcWorkerResponse);
  }
};
