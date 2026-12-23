import { decodeHeicToBlob } from '../core/heic/heic-decoder';
import { isHeicBuffer } from '../core/heic/heic-parser';
import type {
  DecoderPreference,
  HeicDecodeResponse,
  RuntimeMessage,
} from '../shared/types';

const MAX_HEIC_BYTES = 60 * 1024 * 1024;

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read decoded HEIC blob as DataURL'));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('FileReader error'));
    };
    reader.readAsDataURL(blob);
  });
}

async function fetchWithFallback(url: string): Promise<Response> {
  try {
    const resp = await fetch(url, { credentials: 'include' });
    if (resp.status !== 400 && resp.status !== 403) {
      return resp;
    }
    await resp.body?.cancel().catch(() => {});
  } catch {
    // Fallback without cookies for signed bucket/CDN URLs
  }
  return fetch(url, { credentials: 'omit' });
}

async function handleDecodeHeic(
  url: string,
  decoderPreference: DecoderPreference,
): Promise<HeicDecodeResponse> {
  try {
    const resp = await fetchWithFallback(url);
    if (!resp.ok) {
      return {
        ok: false,
        error: `HTTP ${resp.status} while fetching HEIC image`,
      };
    }

    const contentLen = Number(resp.headers.get('Content-Length') ?? 0);
    if (contentLen > MAX_HEIC_BYTES) {
      return {
        ok: false,
        error: 'HEIC image exceeds 60 MB safety limit',
      };
    }

    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (!isHeicBuffer(bytes)) {
      return {
        ok: false,
        notHeic: true,
        error: 'Response is not a HEIC/HEIF container',
      };
    }

    const decoded = await decodeHeicToBlob(bytes, {
      decoderPreference,
      mimeType: 'image/webp',
      quality: 0.92,
    });
    const dataUrl = await blobToDataUrl(decoded.blob);

    return {
      ok: true,
      dataUrl,
      mimeType: decoded.mimeType,
      width: decoded.width,
      height: decoded.height,
      bitDepth: decoded.bitDepth,
      tileCount: decoded.tileCount,
      decoderKind: decoded.decoderKind,
      decodeMs: decoded.decodeMs,
    };
  } catch (err) {
    console.warn('[VidMorph HEIC offscreen]', err);
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, _sender, sendResponse): boolean | undefined => {
    if (!message) return undefined;
    if (message.type === 'OFFSCREEN_PING') {
      sendResponse({ ok: true });
      return false;
    }
    if (message.type !== 'OFFSCREEN_DECODE_HEIC') {
      return undefined;
    }
    void handleDecodeHeic(message.url, message.decoderPreference).then(sendResponse);
    return true;
  },
);
