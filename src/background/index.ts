import { isHeicBuffer } from '../core/heic/heic-parser';
import { probeMediaBuffer, probeMp4Buffer, probeTailBuffer } from '../core/probe/hevc-probe';
import { getSettings } from '../shared/storage';
import type {
  HeicDecodeResponse,
  PageVideoSummary,
  ProbeResult,
  RuntimeMessage,
  TabVideosResponse,
} from '../shared/types';

const PROBE_CHUNK_BYTES = 65536;
const MAX_CACHE_ENTRIES = 200;
const probeCache = new Map<string, ProbeResult>();

const MAX_HEIC_CACHE_ENTRIES = 30;
const MAX_HEIC_CONCURRENCY = 2;
const OFFSCREEN_URL = 'src/offscreen/index.html';
const OFFSCREEN_IDLE_CLOSE_MS = 60_000;

const heicDecodedCache = new Map<string, HeicDecodeResponse>();
const nonHeicCache = new Set<string>();
const inFlightHeic = new Map<string, Promise<HeicDecodeResponse>>();
const heicWaiters: Array<() => void> = [];
let activeHeicJobs = 0;
let offscreenCreatePromise: Promise<void> | null = null;
let offscreenCloseTimer: ReturnType<typeof setTimeout> | null = null;

// Per-tab, per-frame cache of discovered <video> summaries
const tabFrameVideos = new Map<number, Map<number, PageVideoSummary[]>>();

const MENU_TAKEOVER_VIDEO = 'vidmorph-takeover-video';
const MENU_OPEN_LINK = 'vidmorph-open-link';

function cacheProbeResult(url: string, result: ProbeResult): void {
  if (probeCache.has(url)) {
    probeCache.delete(url);
  } else if (probeCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) {
      probeCache.delete(oldest);
    }
  }
  probeCache.set(url, result);
}

function parseTotalSizeFromContentRange(header: string | null): number | null {
  if (!header) return null;
  const slash = header.lastIndexOf('/');
  if (slash < 0) return null;
  const totalStr = header.slice(slash + 1).trim();
  if (totalStr === '*') return null;
  const num = Number(totalStr);
  return Number.isFinite(num) && num > 0 ? num : null;
}

async function probeVideoUrl(url: string, depth = 0): Promise<ProbeResult> {
  if (depth > 2) {
    return { isMp4OrMov: false, isHevc: false, reason: 'Max HLS probe depth exceeded' };
  }

  const cached = probeCache.get(url);
  if (cached) {
    probeCache.delete(url);
    probeCache.set(url, cached);
    return cached;
  }

  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return { isMp4OrMov: false, isHevc: false, reason: 'Unsupported URL scheme' };
  }

  try {
    const headResp = await fetch(url, {
      credentials: 'include',
      headers: {
        Range: `bytes=0-${PROBE_CHUNK_BYTES - 1}`,
      },
    });

    if (!headResp.ok) {
      return {
        isMp4OrMov: false,
        isHevc: false,
        reason: `HTTP ${headResp.status} during probe`,
      };
    }

    const totalSize = parseTotalSizeFromContentRange(headResp.headers.get('Content-Range'));
    const fullBytes = new Uint8Array(await headResp.arrayBuffer());
    const initialResult = probeMediaBuffer(fullBytes, url, 0);

    if (initialResult.isHevc) {
      cacheProbeResult(url, initialResult);
      return initialResult;
    }

    // HLS playlist without CODECS tag -> probe first variant/segment
    if (
      initialResult.container === 'hls' &&
      initialResult.needsSegmentProbe &&
      initialResult.firstSegmentUri
    ) {
      const nextUrl = new URL(initialResult.firstSegmentUri, url).href;
      const segRes = await probeVideoUrl(nextUrl, depth + 1);
      const result: ProbeResult = segRes.isHevc
        ? { ...segRes, container: 'hls' }
        : { isMp4OrMov: false, isHevc: false, container: 'hls', reason: segRes.reason };
      cacheProbeResult(url, result);
      return result;
    }

    if (!initialResult.isMp4OrMov) {
      cacheProbeResult(url, initialResult);
      return initialResult;
    }

    // MP4/MOV moov-at-end handling
    if (headResp.status === 200 && fullBytes.byteLength > PROBE_CHUNK_BYTES) {
      const tailSlice = fullBytes.subarray(Math.max(0, fullBytes.byteLength - 262144));
      const tailRes = probeTailBuffer(tailSlice);
      const tagged = { ...tailRes, container: 'mp4' as const };
      cacheProbeResult(url, tagged);
      return tagged;
    }

    if (initialResult.needsTailRange) {
      let nextOffset = initialResult.moovOffset;
      for (let hop = 0; hop < 5; hop++) {
        let rangeStart: number | null = null;
        let rangeEnd: number | null = null;
        const hopChunk = PROBE_CHUNK_BYTES * 2;

        if (nextOffset !== undefined) {
          rangeStart = nextOffset;
          rangeEnd =
            totalSize !== null
              ? Math.min(totalSize - 1, rangeStart + hopChunk - 1)
              : rangeStart + hopChunk - 1;
        } else if (totalSize !== null) {
          rangeStart = Math.max(0, totalSize - hopChunk);
          rangeEnd = totalSize - 1;
        }

        if (rangeStart === null || rangeEnd === null || rangeEnd < rangeStart) {
          break;
        }

        const tailResp = await fetch(url, {
          credentials: 'include',
          headers: {
            Range: `bytes=${rangeStart}-${rangeEnd}`,
          },
        });
        if (!tailResp.ok) break;

        const tailBytes = new Uint8Array(await tailResp.arrayBuffer());
        const hopRes =
          nextOffset !== undefined
            ? probeMp4Buffer(tailBytes, rangeStart)
            : { ...probeTailBuffer(tailBytes), container: 'mp4' as const };

        if (hopRes.isHevc) {
          cacheProbeResult(url, hopRes);
          return hopRes;
        }
        if (hopRes.needsTailRange && hopRes.moovOffset !== undefined && hopRes.moovOffset > rangeStart) {
          nextOffset = hopRes.moovOffset;
          continue;
        }
        // If moov was larger than hopChunk and truncated at rangeStart, retry once with 1MB window
        if (hopRes.needsTailRange && hopRes.moovOffset === rangeStart && tailBytes.byteLength === hopChunk) {
          const biggerResp = await fetch(url, {
            credentials: 'include',
            headers: {
              Range: `bytes=${rangeStart}-${totalSize !== null ? Math.min(totalSize - 1, rangeStart + 1024 * 1024 - 1) : rangeStart + 1024 * 1024 - 1}`,
            },
          });
          if (biggerResp.ok) {
            const biggerBytes = new Uint8Array(await biggerResp.arrayBuffer());
            const biggerRes = probeMp4Buffer(biggerBytes, rangeStart);
            cacheProbeResult(url, biggerRes);
            return biggerRes;
          }
        }
        cacheProbeResult(url, hopRes);
        return hopRes;
      }
    }

    cacheProbeResult(url, initialResult);
    return initialResult;
  } catch (err) {
    return {
      isMp4OrMov: false,
      isHevc: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function acquireHeicSlot(): Promise<void> {
  if (activeHeicJobs < MAX_HEIC_CONCURRENCY) {
    activeHeicJobs++;
    return;
  }
  await new Promise<void>((resolve) => heicWaiters.push(resolve));
  activeHeicJobs++;
}

function releaseHeicSlot(): void {
  activeHeicJobs = Math.max(0, activeHeicJobs - 1);
  const next = heicWaiters.shift();
  if (next) next();
}

function cacheHeicResult(url: string, res: HeicDecodeResponse): void {
  if (heicDecodedCache.has(url)) {
    heicDecodedCache.delete(url);
  } else if (heicDecodedCache.size >= MAX_HEIC_CACHE_ENTRIES) {
    const oldest = heicDecodedCache.keys().next().value;
    if (oldest !== undefined) heicDecodedCache.delete(oldest);
  }
  heicDecodedCache.set(url, res);
}

function cacheNonHeic(url: string): void {
  if (nonHeicCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = nonHeicCache.values().next().value;
    if (oldest !== undefined) nonHeicCache.delete(oldest);
  }
  nonHeicCache.add(url);
}

function scheduleOffscreenClose(): void {
  if (offscreenCloseTimer !== null) {
    clearTimeout(offscreenCloseTimer);
  }
  offscreenCloseTimer = setTimeout(() => {
    offscreenCloseTimer = null;
    if (activeHeicJobs > 0) {
      scheduleOffscreenClose();
      return;
    }
    if (typeof chrome.offscreen?.closeDocument === 'function') {
      chrome.offscreen.closeDocument().catch(() => {});
    }
  }, OFFSCREEN_IDLE_CLOSE_MS);
}

async function pingOffscreen(): Promise<boolean> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: 'OFFSCREEN_PING' } satisfies RuntimeMessage,
      (res: { ok?: boolean } | undefined) => {
        if (chrome.runtime.lastError || !res?.ok) {
          resolve(false);
        } else {
          resolve(true);
        }
      },
    );
  });
}

async function waitForOffscreenReady(): Promise<void> {
  for (let i = 0; i < 25; i++) {
    if (await pingOffscreen()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function ensureOffscreenDocument(): Promise<void> {
  if (offscreenCloseTimer !== null) {
    clearTimeout(offscreenCloseTimer);
    offscreenCloseTimer = null;
  }

  let hasContext = false;
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
    });
    hasContext = contexts.length > 0;
  }

  if (!hasContext) {
    if (!offscreenCreatePromise) {
      offscreenCreatePromise = chrome.offscreen
        .createDocument({
          url: OFFSCREEN_URL,
          reasons: [chrome.offscreen.Reason.WORKERS],
          justification: 'Decode HEIC/HEIF images with WebCodecs and WASM worker',
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().includes('single offscreen')) {
            throw err;
          }
        })
        .finally(() => {
          offscreenCreatePromise = null;
        });
    }
    await offscreenCreatePromise;
  }

  await waitForOffscreenReady();
}

async function fetchWithFallback(url: string, init: RequestInit): Promise<Response> {
  try {
    const resp = await fetch(url, { ...init, credentials: 'include' });
    if (resp.status !== 400 && resp.status !== 403) {
      return resp;
    }
    await resp.body?.cancel().catch(() => {});
  } catch {
    // Fallback without cookies for signed bucket/CDN URLs
  }
  return fetch(url, { ...init, credentials: 'omit' });
}

async function probeHeadIsHeic(url: string): Promise<'heic' | 'not-heic' | 'error'> {
  try {
    const resp = await fetchWithFallback(url, {
      headers: {
        Range: 'bytes=0-4095',
      },
    });
    if (!resp.ok) {
      return 'error';
    }

    // Always sniff leading ftyp magic bytes instead of trusting Content-Type or URL suffix
    // (some servers/users save HEIC content under a .jpg extension with image/jpeg Content-Type).
    let headBytes: Uint8Array;
    if (resp.body) {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < 4096) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      headBytes = new Uint8Array(Math.min(4096, total));
      let wp = 0;
      for (const c of chunks) {
        const take = Math.min(c.byteLength, headBytes.byteLength - wp);
        if (take <= 0) break;
        headBytes.set(c.subarray(0, take), wp);
        wp += take;
      }
    } else {
      headBytes = new Uint8Array(await resp.arrayBuffer());
    }

    return isHeicBuffer(headBytes) ? 'heic' : 'not-heic';
  } catch {
    return 'error';
  }
}

async function decodeHeicUrl(url: string): Promise<HeicDecodeResponse> {
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return { ok: false, notHeic: true, error: 'Unsupported URL scheme' };
  }

  if (nonHeicCache.has(url)) {
    return { ok: false, notHeic: true };
  }

  const cached = heicDecodedCache.get(url);
  if (cached) {
    heicDecodedCache.delete(url);
    heicDecodedCache.set(url, cached);
    return cached;
  }

  const existing = inFlightHeic.get(url);
  if (existing) {
    return existing;
  }

  const task = (async (): Promise<HeicDecodeResponse> => {
    const probeStatus = await probeHeadIsHeic(url);
    if (probeStatus === 'not-heic') {
      cacheNonHeic(url);
      return { ok: false, notHeic: true };
    }
    if (probeStatus === 'error') {
      return { ok: false, error: 'Failed to probe HEIC URL' };
    }

    const settings = await getSettings();
    await acquireHeicSlot();
    try {
      const sendOffscreenDecode = () =>
        new Promise<HeicDecodeResponse>((resolve) => {
          chrome.runtime.sendMessage(
            {
              type: 'OFFSCREEN_DECODE_HEIC',
              url,
              decoderPreference: settings.decoderPreference,
            } satisfies RuntimeMessage,
            (response: HeicDecodeResponse | undefined) => {
              if (chrome.runtime.lastError || !response) {
                resolve({
                  ok: false,
                  error: chrome.runtime.lastError?.message || 'Offscreen HEIC decode failed',
                });
              } else {
                resolve(response);
              }
            },
          );
        });

      await ensureOffscreenDocument();
      let res = await sendOffscreenDecode();
      if (!res.ok && res.error?.toLowerCase().includes('receiving end does not exist')) {
        await ensureOffscreenDocument();
        res = await sendOffscreenDecode();
      }

      if (res.notHeic) {
        cacheNonHeic(url);
      } else if (res.ok && res.dataUrl) {
        cacheHeicResult(url, res);
      }
      return res;
    } finally {
      releaseHeicSlot();
      scheduleOffscreenClose();
    }
  })().finally(() => {
    inFlightHeic.delete(url);
  });

  inFlightHeic.set(url, task);
  return task;
}

function isRestrictedTabUrl(url?: string): boolean {
  if (!url) return false;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('devtools://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('https://chrome.google.com/webstore') ||
    url.startsWith('https://chromewebstore.google.com')
  );
}

function queryFrameVideos(tabId: number, frameId: number): Promise<PageVideoSummary[] | null> {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(
      tabId,
      { type: 'GET_PAGE_VIDEOS' } satisfies RuntimeMessage,
      { frameId },
      (res: PageVideoSummary[] | undefined) => {
        if (chrome.runtime.lastError || !Array.isArray(res)) {
          resolve(null);
        } else {
          resolve(res.map((v) => ({ ...v, frameId })));
        }
      },
    );
  });
}

async function getTabVideos(tabId: number, tabUrl?: string): Promise<TabVideosResponse> {
  if (isRestrictedTabUrl(tabUrl)) {
    return { videos: [], status: 'restricted' };
  }

  let frameMap = tabFrameVideos.get(tabId);
  const frameIdsToQuery = new Set<number>([0]);
  if (frameMap) {
    for (const fid of frameMap.keys()) {
      frameIdsToQuery.add(fid);
    }
  }

  let topResult = await queryFrameVideos(tabId, 0);

  if (topResult === null) {
    if (tabUrl?.startsWith('file://')) {
      return { videos: [], status: 'file_no_access' };
    }

    // Tab may have been open before extension install/reload — inject content.js dynamically
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content.js'],
      });
      await new Promise((r) => setTimeout(r, 150));
      topResult = await queryFrameVideos(tabId, 0);
      frameMap = tabFrameVideos.get(tabId);
      if (frameMap) {
        for (const fid of frameMap.keys()) {
          frameIdsToQuery.add(fid);
        }
      }
    } catch {
      return { videos: [], status: 'error' };
    }
  }

  const allVideos: PageVideoSummary[] = [];
  const seen = new Set<string>();

  const pushUnique = (list: PageVideoSummary[] | null, fid: number) => {
    if (!list) return;
    for (const v of list) {
      const key = `${fid}:${v.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      allVideos.push({ ...v, frameId: fid });
    }
  };

  pushUnique(topResult, 0);

  const subQueries: Promise<void>[] = [];
  for (const fid of frameIdsToQuery) {
    if (fid === 0) continue;
    subQueries.push(
      queryFrameVideos(tabId, fid).then((res) => {
        if (res) {
          pushUnique(res, fid);
        } else {
          // Prune stale frame
          tabFrameVideos.get(tabId)?.delete(fid);
        }
      }),
    );
  }
  await Promise.all(subQueries);

  return { videos: allVideos, status: 'ok' };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabFrameVideos.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    tabFrameVideos.delete(tabId);
  }
});

function registerContextMenus(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_TAKEOVER_VIDEO,
      title: '使用 VidMorph (H.265) 接管此视频',
      contexts: ['video'],
    });
    chrome.contextMenus.create({
      id: MENU_OPEN_LINK,
      title: '在 VidMorph 中打开视频 / HEIC 图片',
      contexts: ['link', 'image'],
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  registerContextMenus();
  // Inject content script into already-open tabs so users don't have to manually reload tabs after extension install/update
  chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }, (tabs) => {
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        chrome.scripting
          .executeScript({
            target: { tabId: tab.id, allFrames: true },
            files: ['content.js'],
          })
          .catch(() => {});
      }
    }
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_TAKEOVER_VIDEO && tab?.id !== undefined) {
    chrome.tabs.sendMessage(
      tab.id,
      {
        type: 'TAKEOVER_VIDEO',
        videoId: info.srcUrl ? `src:${info.srcUrl}` : 'active',
      } satisfies RuntimeMessage,
      { frameId: info.frameId ?? 0 },
      () => void chrome.runtime.lastError,
    );
  } else if (info.menuItemId === MENU_OPEN_LINK) {
    const targetUrl = info.linkUrl || info.srcUrl;
    if (targetUrl && (targetUrl.startsWith('http://') || targetUrl.startsWith('https://'))) {
      const playerUrl = chrome.runtime.getURL(
        `src/player/index.html?standalone=1&url=${encodeURIComponent(targetUrl)}`,
      );
      chrome.tabs.create({ url: playerUrl });
    }
  }
});

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender, sendResponse): boolean | undefined => {
    if (message.type === 'PROBE_VIDEO_URL') {
      probeVideoUrl(message.url).then(sendResponse);
      return true;
    }

    if (message.type === 'DECODE_HEIC_URL') {
      decodeHeicUrl(message.url).then(sendResponse);
      return true;
    }

    if (message.type === 'REPORT_FRAME_VIDEOS' && sender.tab?.id !== undefined) {
      const tabId = sender.tab.id;
      const frameId = sender.frameId ?? 0;
      let frameMap = tabFrameVideos.get(tabId);
      if (!frameMap) {
        frameMap = new Map();
        tabFrameVideos.set(tabId, frameMap);
      }
      frameMap.set(
        frameId,
        message.videos.map((v) => ({ ...v, frameId })),
      );
      return false;
    }

    if (message.type === 'GET_TAB_VIDEOS') {
      getTabVideos(message.tabId, message.tabUrl).then(sendResponse);
      return true;
    }

    if (message.type === 'TAKEOVER_VIDEO' && message.tabId !== undefined) {
      chrome.tabs.sendMessage(
        message.tabId,
        { type: 'TAKEOVER_VIDEO', videoId: message.videoId } satisfies RuntimeMessage,
        { frameId: message.frameId ?? 0 },
        (res) => sendResponse(res ?? { ok: false }),
      );
      return true;
    }

    if (message.type === 'RESTORE_VIDEO' && message.tabId !== undefined) {
      chrome.tabs.sendMessage(
        message.tabId,
        { type: 'RESTORE_VIDEO', videoId: message.videoId } satisfies RuntimeMessage,
        { frameId: message.frameId ?? 0 },
        (res) => sendResponse(res ?? { ok: false }),
      );
      return true;
    }

    if (message.type === 'UPDATE_TAB_BADGE' && sender.tab?.id !== undefined) {
      const text = message.count > 0 ? String(message.count) : '';
      chrome.action.setBadgeText({ tabId: sender.tab.id, text });
      if (message.count > 0) {
        chrome.action.setBadgeBackgroundColor({
          tabId: sender.tab.id,
          color: '#27272a',
        });
      }
      return false;
    }

    if (message.type === 'OPEN_STANDALONE_PLAYER') {
      const query = message.url
        ? `?standalone=1&url=${encodeURIComponent(message.url)}`
        : '?standalone=1';
      chrome.tabs.create({
        url: chrome.runtime.getURL(`src/player/index.html${query}`),
      });
      return false;
    }

    return undefined;
  },
);
