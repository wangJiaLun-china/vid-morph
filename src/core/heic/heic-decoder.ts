import type { ActiveDecoderKind, DecoderPreference } from '../../shared/types';
import type {
  HevcWorkerRequest,
  HevcWorkerResponse,
  SerializedYuvFrame,
} from '../../workers/hevc-wasm.worker';
import {
  buildWebCodecsConfigCandidates,
  convertHvccSampleToAnnexB,
  stripParamSetsFromHvccSample,
} from '../demuxer/hevc-nal-converter';
import { WebCodecsHevcDecoder } from '../decoders/webcodecs-decoder';
import {
  parseHeic,
  type HeicColorInfo,
  type HeicTile,
  type ParsedHeicImage,
  type ParsedHeicPlane,
} from './heic-parser';

export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type AnyCanvas2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface RawYuvPlaneFrame {
  y: Uint8Array | Uint16Array;
  cb: Uint8Array | Uint16Array;
  cr: Uint8Array | Uint16Array;
  width: number;
  height: number;
  chromaWidth: number;
  chromaHeight: number;
  bitDepth: number;
}

export interface DecodedHeicCanvasResult {
  canvas: AnyCanvas;
  width: number;
  height: number;
  bitDepth: 8 | 10;
  tileCount: number;
  decoderKind: ActiveDecoderKind;
  decodeMs: number;
  isGrid: boolean;
}

export interface DecodedHeicBlobResult {
  blob: Blob;
  mimeType: string;
  width: number;
  height: number;
  bitDepth: 8 | 10;
  tileCount: number;
  decoderKind: ActiveDecoderKind;
  decodeMs: number;
  isGrid: boolean;
}

export interface RawHevcDecoderLike {
  feed(annexB: Uint8Array): void;
  drain(): RawYuvPlaneFrame[];
  flush(): RawYuvPlaneFrame[];
  destroy(): void;
}

export interface RawWasmDecodedPlane {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  tileCount: number;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * Convert a decoded YUV (4:2:0 / 4:2:2 / 4:4:4 / 4:0:0, 8-bit or 10-bit) frame into RGBA bytes.
 * Defaults to full-range BT.601 when `colorInfo` is absent (Apple/HEIF convention).
 */
export function yuvToRgba(
  frame: RawYuvPlaneFrame,
  colorInfo?: HeicColorInfo,
): Uint8ClampedArray {
  const { width, height, chromaWidth, chromaHeight, y, cb, cr } = frame;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const fullRange = colorInfo?.fullRange ?? true;
  const isBt709 = colorInfo?.matrixCoefficients === 1;
  const hasChroma = chromaWidth > 0 && chromaHeight > 0 && cb.length > 0 && cr.length > 0;
  const is10Bit = frame.bitDepth > 8;
  const chromaCenter = is10Bit ? 512 : 128;

  for (let row = 0; row < height; row++) {
    const cy = hasChroma
      ? Math.min(chromaHeight - 1, Math.floor((row * chromaHeight) / height))
      : 0;
    const yRowOff = row * width;
    const cRowOff = cy * chromaWidth;

    for (let col = 0; col < width; col++) {
      const yIdx = yRowOff + col;
      const rawY = y[yIdx];
      const yVal = is10Bit ? (rawY * 255) / 1023 : rawY;

      let cbVal = 0;
      let crVal = 0;
      if (hasChroma) {
        const cx = Math.min(chromaWidth - 1, Math.floor((col * chromaWidth) / width));
        const rawCb = cb[cRowOff + cx];
        const rawCr = cr[cRowOff + cx];
        if (is10Bit) {
          cbVal = ((rawCb - chromaCenter) * 255) / 1023;
          crVal = ((rawCr - chromaCenter) * 255) / 1023;
        } else {
          cbVal = rawCb - 128;
          crVal = rawCr - 128;
        }
      }

      let r: number;
      let g: number;
      let b: number;

      if (fullRange) {
        if (isBt709) {
          r = yVal + 1.5748 * crVal;
          g = yVal - 0.187324 * cbVal - 0.468124 * crVal;
          b = yVal + 1.8556 * cbVal;
        } else {
          r = yVal + 1.402 * crVal;
          g = yVal - 0.344136 * cbVal - 0.714136 * crVal;
          b = yVal + 1.772 * cbVal;
        }
      } else {
        const yScaled = (yVal - 16) * 1.16438356;
        if (isBt709) {
          r = yScaled + 1.792741 * crVal;
          g = yScaled - 0.213249 * cbVal - 0.532909 * crVal;
          b = yScaled + 2.112402 * cbVal;
        } else {
          r = yScaled + 1.596027 * crVal;
          g = yScaled - 0.391762 * cbVal - 0.812968 * crVal;
          b = yScaled + 2.017232 * cbVal;
        }
      }

      const outIdx = yIdx * 4;
      rgba[outIdx] = clampByte(r);
      rgba[outIdx + 1] = clampByte(g);
      rgba[outIdx + 2] = clampByte(b);
      rgba[outIdx + 3] = 255;
    }
  }

  return rgba;
}

/**
 * Pure (Canvas-free) HEIC tile decode & stitch helper suitable for Node integration tests
 * as well as headless verification using `@hevcjs/core/decoder`.
 */
export async function decodeHeicTilesWithRawWasm(
  parsed: ParsedHeicImage,
  createDecoder: () => Promise<RawHevcDecoderLike>,
): Promise<RawWasmDecodedPlane> {
  const outW = parsed.outputWidth;
  const outH = parsed.outputHeight;
  const outRgba = new Uint8ClampedArray(outW * outH * 4);
  const decoder = await createDecoder();

  try {
    for (const tile of parsed.tiles) {
      const annexB = convertHvccSampleToAnnexB(
        tile.data,
        tile.parsedHvcC.nalLengthSize,
        tile.parsedHvcC.paramSets,
        true,
      );
      decoder.feed(annexB);
      const frames = [...decoder.drain(), ...decoder.flush()];
      if (frames.length === 0) {
        throw new Error(`HEVC WASM produced no frame for tile (${tile.col}, ${tile.row})`);
      }
      const frame = frames[frames.length - 1];
      const tileRgba = yuvToRgba(frame, parsed.colorInfo);
      const dstBaseX = tile.col * tile.width;
      const dstBaseY = tile.row * tile.height;
      const copyW = Math.min(frame.width, outW - dstBaseX);
      const copyH = Math.min(frame.height, outH - dstBaseY);

      for (let r = 0; r < copyH; r++) {
        const srcStart = r * frame.width * 4;
        const srcEnd = srcStart + copyW * 4;
        const dstStart = ((dstBaseY + r) * outW + dstBaseX) * 4;
        outRgba.set(tileRgba.subarray(srcStart, srcEnd), dstStart);
      }
    }
  } finally {
    decoder.destroy();
  }

  return {
    width: outW,
    height: outH,
    rgba: outRgba,
    tileCount: parsed.tiles.length,
  };
}

function createWorkingCanvas(width: number, height: number): {
  canvas: AnyCanvas;
  ctx: AnyCanvas2DContext;
} {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to create Canvas 2D context');
    return { canvas, ctx };
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to create OffscreenCanvas 2D context');
    return { canvas, ctx };
  }
  throw new Error('Neither DOM Canvas nor OffscreenCanvas is available');
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function groupTilesByHvcC(tiles: HeicTile[]): HeicTile[][] {
  const groups: HeicTile[][] = [];
  for (const tile of tiles) {
    const last = groups[groups.length - 1];
    if (last && bytesEqual(last[0].hvcCBytes, tile.hvcCBytes)) {
      last.push(tile);
    } else {
      groups.push([tile]);
    }
  }
  return groups;
}

async function decodePlaneWithWebCodecs(
  plane: ParsedHeicPlane,
): Promise<{ canvas: AnyCanvas; ctx: AnyCanvas2DContext; decoderKind: ActiveDecoderKind }> {
  const { canvas, ctx } = createWorkingCanvas(plane.outputWidth, plane.outputHeight);
  const groups = groupTilesByHvcC(plane.tiles);
  let activeKind: ActiveDecoderKind = 'webcodecs-hw';

  for (const group of groups) {
    const lead = group[0];
    const candidates = buildWebCodecsConfigCandidates(
      { codec: lead.codec, codedWidth: lead.width, codedHeight: lead.height },
      lead.hvcCBytes,
    );

    let chosenConfig: VideoDecoderConfig | null = null;
    for (const cfg of candidates) {
      try {
        const res = await VideoDecoder.isConfigSupported(cfg);
        if (res.supported && res.config) {
          chosenConfig = res.config;
          break;
        }
      } catch {
        // Try next candidate
      }
    }

    if (!chosenConfig) {
      throw new Error(`WebCodecs does not support HEIC codec ${lead.codec}`);
    }

    activeKind =
      chosenConfig.hardwareAcceleration === 'no-preference'
        ? 'webcodecs-sw'
        : 'webcodecs-hw';

    const decodedFrames: VideoFrame[] = [];
    let decodeErr: Error | null = null;

    const decoder = new VideoDecoder({
      output: (frame) => decodedFrames.push(frame),
      error: (err) => {
        decodeErr = err instanceof Error ? err : new Error(String(err));
      },
    });

    try {
      decoder.configure(chosenConfig);
      for (let i = 0; i < group.length; i++) {
        const tile = group[i];
        const cleanData = stripParamSetsFromHvccSample(
          tile.data,
          tile.parsedHvcC.nalLengthSize,
        );
        const chunk = new EncodedVideoChunk({
          type: 'key',
          timestamp: i * 1000,
          duration: 1000,
          data: cleanData,
        });
        decoder.decode(chunk);
      }
      await decoder.flush();

      if (decodeErr) {
        throw decodeErr;
      }
      if (decodedFrames.length !== group.length) {
        throw new Error(
          `WebCodecs decoded ${decodedFrames.length}/${group.length} HEIC tiles`,
        );
      }

      for (let i = 0; i < group.length; i++) {
        const tile = group[i];
        const frame = decodedFrames[i];
        ctx.drawImage(frame, tile.col * tile.width, tile.row * tile.height);
      }
    } finally {
      for (const f of decodedFrames) {
        try {
          f.close();
        } catch {
          // Ignore close errors
        }
      }
      if (decoder.state !== 'closed') {
        try {
          decoder.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  return { canvas, ctx, decoderKind: activeKind };
}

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

class OneShotWasmTileWorker {
  private worker: Worker;
  private nextReqId = 1;
  private pending = new Map<
    number,
    { resolve: (res: HevcWorkerResponse) => void; reject: (err: Error) => void }
  >();

  constructor() {
    this.worker = new Worker(
      new URL('../../workers/hevc-wasm.worker.ts', import.meta.url),
      { type: 'module' },
    );
    this.worker.onmessage = (event: MessageEvent<HevcWorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      this.pending.delete(msg.reqId);
      if (msg.type === 'error') {
        entry.reject(new Error(msg.message));
      } else {
        entry.resolve(msg);
      }
    };
    this.worker.onerror = (event: ErrorEvent) => {
      const err = new Error(event.message || 'HEIC WASM worker error');
      for (const entry of this.pending.values()) {
        entry.reject(err);
      }
      this.pending.clear();
    };
  }

  private request(req: HevcWorkerRequest, transfer?: Transferable[]): Promise<HevcWorkerResponse> {
    return new Promise((resolve, reject) => {
      this.pending.set(req.reqId, { resolve, reject });
      if (transfer && transfer.length > 0) {
        this.worker.postMessage(req, transfer);
      } else {
        this.worker.postMessage(req);
      }
    });
  }

  async init(): Promise<void> {
    const { wasmUrl, wasmBinaryUrl } = resolveWasmUrls();
    await this.request({
      type: 'init',
      reqId: this.nextReqId++,
      wasmUrl,
      wasmBinaryUrl,
    });
  }

  async decodeTile(tile: HeicTile): Promise<SerializedYuvFrame> {
    const annexB = convertHvccSampleToAnnexB(
      tile.data,
      tile.parsedHvcC.nalLengthSize,
      tile.parsedHvcC.paramSets,
      true,
    );
    const transferBuf = annexB.buffer.slice(
      annexB.byteOffset,
      annexB.byteOffset + annexB.byteLength,
    ) as ArrayBuffer;

    const decodeRes = await this.request(
      { type: 'decode', reqId: this.nextReqId++, data: transferBuf },
      [transferBuf],
    );
    const flushRes = await this.request({ type: 'flush', reqId: this.nextReqId++ });

    const allFrames: SerializedYuvFrame[] = [];
    if (decodeRes.type === 'frames') allFrames.push(...decodeRes.frames);
    if (flushRes.type === 'frames') allFrames.push(...flushRes.frames);

    if (allFrames.length === 0) {
      throw new Error(`HEVC WASM produced no frame for tile (${tile.col}, ${tile.row})`);
    }
    return allFrames[allFrames.length - 1];
  }

  close(): void {
    for (const entry of this.pending.values()) {
      entry.reject(new Error('WASM worker terminated'));
    }
    this.pending.clear();
    this.worker.terminate();
  }
}

async function decodePlaneWithWasmWorker(
  plane: ParsedHeicPlane,
): Promise<{ canvas: AnyCanvas; ctx: AnyCanvas2DContext; decoderKind: ActiveDecoderKind }> {
  const { canvas, ctx } = createWorkingCanvas(plane.outputWidth, plane.outputHeight);
  const tileCanvas = createWorkingCanvas(1, 1);
  const worker = new OneShotWasmTileWorker();

  try {
    await worker.init();
    for (const tile of plane.tiles) {
      const f = await worker.decodeTile(tile);
      const y = f.bitDepth === 8 ? new Uint8Array(f.y) : new Uint16Array(f.y);
      const cb = f.bitDepth === 8 ? new Uint8Array(f.cb) : new Uint16Array(f.cb);
      const cr = f.bitDepth === 8 ? new Uint8Array(f.cr) : new Uint16Array(f.cr);

      const rgba = yuvToRgba(
        {
          y,
          cb,
          cr,
          width: f.width,
          height: f.height,
          chromaWidth: f.chromaWidth,
          chromaHeight: f.chromaHeight,
          bitDepth: f.bitDepth,
        },
        plane.colorInfo,
      );

      if (tileCanvas.canvas.width !== f.width || tileCanvas.canvas.height !== f.height) {
        tileCanvas.canvas.width = f.width;
        tileCanvas.canvas.height = f.height;
      }
      const imgData = new ImageData(
        new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength),
        f.width,
        f.height,
      );
      tileCanvas.ctx.putImageData(imgData, 0, 0);
      ctx.drawImage(tileCanvas.canvas, tile.col * tile.width, tile.row * tile.height);
    }
  } finally {
    worker.close();
  }

  return { canvas, ctx, decoderKind: 'wasm' };
}

async function decodePlane(
  plane: ParsedHeicPlane,
  preference: DecoderPreference,
): Promise<{ canvas: AnyCanvas; ctx: AnyCanvas2DContext; decoderKind: ActiveDecoderKind }> {
  if (preference !== 'wasm' && WebCodecsHevcDecoder.isAvailable()) {
    try {
      return await decodePlaneWithWebCodecs(plane);
    } catch (err) {
      if (preference === 'webcodecs') {
        throw err;
      }
    }
  } else if (preference === 'webcodecs') {
    throw new Error('WebCodecs VideoDecoder is unavailable for HEIC decoding');
  }

  return decodePlaneWithWasmWorker(plane);
}

function applyTransformChain(
  sourceCanvas: AnyCanvas,
  transforms: ParsedHeicPlane['transforms'],
): AnyCanvas {
  let current = sourceCanvas;
  for (const step of transforms) {
    if (step.type === 'clap') {
      const { width, height, offsetX, offsetY } = step.clap;
      const next = createWorkingCanvas(width, height);
      next.ctx.drawImage(current, offsetX, offsetY, width, height, 0, 0, width, height);
      current = next.canvas;
    } else if (step.type === 'irot') {
      const deg = step.angleDegCcw;
      const swap = deg === 90 || deg === 270;
      const nextW = swap ? current.height : current.width;
      const nextH = swap ? current.width : current.height;
      const next = createWorkingCanvas(nextW, nextH);
      next.ctx.save();
      next.ctx.translate(nextW / 2, nextH / 2);
      // ISO 23008-12 irot is counter-clockwise
      next.ctx.rotate((-deg * Math.PI) / 180);
      next.ctx.drawImage(current, -current.width / 2, -current.height / 2);
      next.ctx.restore();
      current = next.canvas;
    } else if (step.type === 'imir') {
      const next = createWorkingCanvas(current.width, current.height);
      next.ctx.save();
      if (step.axis === 'horizontal') {
        // Flip across vertical axis (mirror left <-> right)
        next.ctx.translate(current.width, 0);
        next.ctx.scale(-1, 1);
      } else {
        // Flip across horizontal axis (mirror top <-> bottom)
        next.ctx.translate(0, current.height);
        next.ctx.scale(1, -1);
      }
      next.ctx.drawImage(current, 0, 0);
      next.ctx.restore();
      current = next.canvas;
    }
  }
  return current;
}

/**
 * Decode a HEIC / HEIF file into a ready-to-render Canvas (`HTMLCanvasElement` or `OffscreenCanvas`).
 */
export async function decodeHeicToCanvas(
  data: Uint8Array,
  options?: { decoderPreference?: DecoderPreference },
): Promise<DecodedHeicCanvasResult> {
  const startMs = performance.now();
  const preference = options?.decoderPreference ?? 'auto';
  const parsed = parseHeic(data);

  const primary = await decodePlane(parsed, preference);

  if (parsed.alpha) {
    try {
      const alphaDecoded = await decodePlane(parsed.alpha, preference);
      const w = Math.min(primary.canvas.width, alphaDecoded.canvas.width);
      const h = Math.min(primary.canvas.height, alphaDecoded.canvas.height);
      const colorData = primary.ctx.getImageData(0, 0, w, h);
      const alphaData = alphaDecoded.ctx.getImageData(0, 0, w, h);
      const cd = colorData.data;
      const ad = alphaData.data;
      for (let i = 3; i < cd.length; i += 4) {
        cd[i] = ad[i - 3]; // Copy luma (R) into alpha channel
      }
      primary.ctx.putImageData(colorData, 0, 0);
    } catch {
      // Fall back to opaque image if alpha decode fails
    }
  }

  const finalCanvas = applyTransformChain(primary.canvas, parsed.transforms);
  const decodeMs = Math.max(1, Math.round(performance.now() - startMs));

  return {
    canvas: finalCanvas,
    width: finalCanvas.width,
    height: finalCanvas.height,
    bitDepth: parsed.bitDepth,
    tileCount: parsed.tiles.length,
    decoderKind: primary.decoderKind,
    decodeMs,
    isGrid: parsed.isGrid,
  };
}

export async function canvasToEncodedBlob(
  canvas: AnyCanvas,
  mimeType: 'image/webp' | 'image/png' | 'image/jpeg' = 'image/webp',
  quality = 0.92,
): Promise<{ blob: Blob; mimeType: string }> {
  const encodeOne = async (type: string): Promise<Blob | null> => {
    if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
      try {
        return await canvas.convertToBlob({ type, quality });
      } catch {
        return null;
      }
    }
    return new Promise((resolve) => {
      (canvas as HTMLCanvasElement).toBlob((b) => resolve(b), type, quality);
    });
  };

  const primary = await encodeOne(mimeType);
  if (primary && (primary.type === mimeType || mimeType === 'image/png')) {
    return { blob: primary, mimeType: primary.type || mimeType };
  }

  const fallback = await encodeOne('image/png');
  if (!fallback) {
    throw new Error('Failed to encode decoded HEIC canvas to image blob');
  }
  return { blob: fallback, mimeType: 'image/png' };
}

/**
 * Decode a HEIC / HEIF file into an encoded Blob (WebP / PNG / JPEG) suitable for `<img>` or download.
 */
export async function decodeHeicToBlob(
  data: Uint8Array,
  options?: {
    decoderPreference?: DecoderPreference;
    mimeType?: 'image/webp' | 'image/png' | 'image/jpeg';
    quality?: number;
  },
): Promise<DecodedHeicBlobResult> {
  const decoded = await decodeHeicToCanvas(data, {
    decoderPreference: options?.decoderPreference,
  });
  const encoded = await canvasToEncodedBlob(
    decoded.canvas,
    options?.mimeType ?? 'image/webp',
    options?.quality ?? 0.92,
  );
  return {
    blob: encoded.blob,
    mimeType: encoded.mimeType,
    width: decoded.width,
    height: decoded.height,
    bitDepth: decoded.bitDepth,
    tileCount: decoded.tileCount,
    decoderKind: decoded.decoderKind,
    decodeMs: decoded.decodeMs,
    isGrid: decoded.isGrid,
  };
}
