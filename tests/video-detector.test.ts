// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { VideoDetector } from '../src/content/detector';
import type { OverlayManager } from '../src/content/overlay-manager';
import { DEFAULT_SETTINGS } from '../src/shared/storage';

function createStubOverlayManager(): OverlayManager {
  const mounted = new Set<string>();
  return {
    hasOverlay: (id: string) => mounted.has(id),
    getActiveCount: () => mounted.size,
    mount: (id: string) => mounted.add(id),
    unmount: (id: string) => mounted.delete(id),
    unmountAll: () => mounted.clear(),
    broadcastSettings: () => {},
    destroy: () => mounted.clear(),
  } as unknown as OverlayManager;
}

describe('VideoDetector DOM & Shadow DOM discovery', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('discovers regular <video>, nested open shadowRoot <video>, and dynamically added <video>', async () => {
    const v1 = document.createElement('video');
    v1.src = 'https://example.com/a.mp4';
    document.body.appendChild(v1);

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const v2 = document.createElement('video');
    v2.src = 'https://example.com/b.mkv';
    shadow.appendChild(v2);
    document.body.appendChild(host);

    const detector = new VideoDetector(
      DEFAULT_SETTINGS,
      true,
      createStubOverlayManager(),
    );
    detector.start();

    let summaries = detector.getPageSummaries();
    expect(summaries).toHaveLength(2);
    expect(summaries.map((s) => s.src)).toEqual([
      'https://example.com/a.mp4',
      'https://example.com/b.mkv',
    ]);

    // Add a <video> dynamically inside shadowRoot and verify rescan / MutationObserver detects it
    const v3 = document.createElement('video');
    v3.src = 'https://example.com/c.m3u8';
    shadow.appendChild(v3);
    await new Promise((r) => setTimeout(r, 20));

    summaries = detector.getPageSummaries();
    expect(summaries).toHaveLength(3);
    expect(summaries.map((s) => s.src)).toContain('https://example.com/c.m3u8');

    // Remove v1 from DOM and verify rescan prunes disconnected elements
    v1.remove();
    await new Promise((r) => setTimeout(r, 20));
    summaries = detector.getPageSummaries();
    expect(summaries).toHaveLength(2);
    expect(summaries.map((s) => s.src)).not.toContain('https://example.com/a.mp4');

    detector.destroy();
  });
});
