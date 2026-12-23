// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeicImageDetector } from '../src/content/heic-detector';
import { DEFAULT_SETTINGS } from '../src/shared/storage';
import type { RuntimeMessage } from '../src/shared/types';

// 1x1 transparent PNG data URL
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('HeicImageDetector DOM & Shadow DOM auto-fix', () => {
  const originalChrome = (globalThis as Record<string, unknown>).chrome;
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).chrome = originalChrome;
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
    vi.restoreAllMocks();
  });

  it('replaces broken/HEIC <img> in regular DOM and open Shadow DOM with blob URLs and revokes on removal', async () => {
    const requestedUrls: string[] = [];
    const createdBlobUrls: string[] = [];
    const revokedUrls: string[] = [];

    URL.createObjectURL = vi.fn(() => {
      const u = `blob:https://example.com/${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((msg: RuntimeMessage, cb?: (res: unknown) => void) => {
          if (msg.type === 'DECODE_HEIC_URL') {
            requestedUrls.push(msg.url);
            cb?.({ ok: true, dataUrl: TINY_PNG_DATA_URL });
          } else {
            cb?.({ ok: true });
          }
        }),
      },
    };

    const img1 = document.createElement('img');
    img1.src = 'https://example.com/photo.heic';
    document.body.appendChild(img1);

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const img2 = document.createElement('img');
    img2.src = 'https://example.com/api/media?id=99';
    shadow.appendChild(img2);
    document.body.appendChild(host);

    const detector = new HeicImageDetector(DEFAULT_SETTINGS, true);
    detector.start();

    // Wait for explicit .heic img1 decode
    await new Promise((r) => setTimeout(r, 20));
    expect(requestedUrls).toContain('https://example.com/photo.heic');
    expect(img1.src).toBe(createdBlobUrls[0]);
    expect(img1.dataset.vidmorphHeicSrc).toBe('https://example.com/photo.heic');

    // Extensionless URL img2 triggers on native error event inside Shadow DOM
    img2.dispatchEvent(new Event('error'));
    await new Promise((r) => setTimeout(r, 20));
    expect(requestedUrls).toContain('https://example.com/api/media?id=99');
    expect(img2.src).toBe(createdBlobUrls[1]);
    expect(img2.dataset.vidmorphHeicSrc).toBe('https://example.com/api/media?id=99');

    // Removing img1 revokes its blob URL
    img1.remove();
    await new Promise((r) => setTimeout(r, 20));
    expect(revokedUrls).toContain(createdBlobUrls[0]);

    detector.destroy();
    expect(revokedUrls).toContain(createdBlobUrls[1]);
  });

  it('does not decode images when heicEnabled is false', async () => {
    const sendMock = vi.fn();
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: sendMock,
      },
    };

    const img = document.createElement('img');
    img.src = 'https://example.com/disabled.heic';
    document.body.appendChild(img);

    const detector = new HeicImageDetector({ ...DEFAULT_SETTINGS, heicEnabled: false }, true);
    detector.start();
    await new Promise((r) => setTimeout(r, 20));

    expect(sendMock).not.toHaveBeenCalled();
    detector.destroy();
  });

  it('auto-fixes disguised .jpg images containing HEIC bytes when browser fires img error', async () => {
    const requestedUrls: string[] = [];
    const createdBlobUrls: string[] = [];

    URL.createObjectURL = vi.fn(() => {
      const u = `blob:https://example.com/disguised-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((msg: RuntimeMessage, cb?: (res: unknown) => void) => {
          if (msg.type === 'DECODE_HEIC_URL') {
            requestedUrls.push(msg.url);
            cb?.({ ok: true, dataUrl: TINY_PNG_DATA_URL });
          } else {
            cb?.({ ok: true });
          }
        }),
      },
    };

    const img = document.createElement('img');
    img.src = 'https://example.com/IMG_2026.jpg';
    document.body.appendChild(img);

    const detector = new HeicImageDetector(DEFAULT_SETTINGS, true);
    detector.start();

    // Before error fires, a normal .jpg URL shouldn't trigger speculative network fetch
    await new Promise((r) => setTimeout(r, 15));
    expect(requestedUrls).toHaveLength(0);

    // Once Chrome fails to decode the disguised .jpg (because bytes are HEIC), error fires and VidMorph fixes it
    img.dispatchEvent(new Event('error'));
    await new Promise((r) => setTimeout(r, 20));
    expect(requestedUrls).toEqual(['https://example.com/IMG_2026.jpg']);
    expect(img.src).toBe(createdBlobUrls[0]);
    expect(img.dataset.vidmorphHeicSrc).toBe('https://example.com/IMG_2026.jpg');

    detector.destroy();
  });

  it('handles vue-lazyload lazy="loading" images even when replaced with data placeholder in-flight and retries transient errors', async () => {
    const createdBlobUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:https://example.com/vue-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn();

    let callCount = 0;
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((msg: RuntimeMessage, cb?: (res: unknown) => void) => {
          if (msg.type === 'DECODE_HEIC_URL') {
            callCount++;
            if (callCount === 1) {
              // Simulate transient offscreen wake error on first try
              cb?.({ ok: false, error: 'Could not establish connection. Receiving end does not exist.' });
            } else {
              setTimeout(() => cb?.({ ok: true, dataUrl: TINY_PNG_DATA_URL }), 30);
            }
          } else {
            cb?.({ ok: true });
          }
        }),
      },
    };

    const img = document.createElement('img');
    img.setAttribute('lazy', 'loading');
    img.src = 'https://oss.example.com/file.jpg?x-oss-process=image/resize,p_40';
    document.body.appendChild(img);

    const detector = new HeicImageDetector(DEFAULT_SETTINGS, true);
    detector.start();

    img.dispatchEvent(new Event('error'));
    // Simulate vue-lazyload swapping to an error data URI while decode retry runs
    img.src = TINY_PNG_DATA_URL;
    img.setAttribute('lazy', 'error');

    await new Promise((r) => setTimeout(r, 750));
    expect(callCount).toBe(2);
    expect(img.src).toBe(createdBlobUrls[0]);
    expect(img.getAttribute('lazy')).toBe('loaded');
    expect(img.dataset.vidmorphHeicSrc).toBe(
      'https://oss.example.com/file.jpg?x-oss-process=image/resize,p_40',
    );

    detector.destroy();
  });
});
