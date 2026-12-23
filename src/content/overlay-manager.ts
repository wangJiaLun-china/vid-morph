import type {
  BlobPortRequest,
  BlobPortResponse,
  ExtensionSettings,
  InitialVideoState,
  OverlayMessage,
} from '../shared/types';

interface ActiveOverlay {
  videoId: string;
  video: HTMLVideoElement;
  host: HTMLElement;
  iframe: HTMLIFrameElement;
  nonce: string;
  originalVisibility: string;
  originalPointerEvents: string;
  originalMuted: boolean;
  resizeObserver: ResizeObserver;
  mutationObserver: MutationObserver;
  blobChannel?: MessageChannel;
  cleanupListeners: () => void;
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class OverlayManager {
  private readonly overlays = new Map<string, ActiveOverlay>();
  private readonly extensionOrigin = new URL(chrome.runtime.getURL('')).origin;
  private onRestoreCallback?: (videoId: string) => void;
  private onBadgeChangeCallback?: (count: number) => void;

  constructor(options?: {
    onRestore?: (videoId: string) => void;
    onBadgeChange?: (count: number) => void;
  }) {
    this.onRestoreCallback = options?.onRestore;
    this.onBadgeChangeCallback = options?.onBadgeChange;
    window.addEventListener('message', this.handleWindowMessage);
  }

  hasOverlay(videoId: string): boolean {
    return this.overlays.has(videoId);
  }

  getActiveCount(): number {
    return this.overlays.size;
  }

  mount(
    videoId: string,
    video: HTMLVideoElement,
    src: string,
    settings: ExtensionSettings,
  ): void {
    if (this.overlays.has(videoId)) return;

    const originalVisibility = video.style.visibility;
    const originalPointerEvents = video.style.pointerEvents;
    const originalMuted = video.muted;
    const initialState: InitialVideoState = {
      videoId,
      src,
      isBlobUrl: src.startsWith('blob:'),
      autoplay: !video.paused || video.autoplay,
      muted: video.muted,
      loop: video.loop,
      poster: video.poster || undefined,
      currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      volume: Number.isFinite(video.volume) ? video.volume : 1,
      playbackRate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
      decoderPreference: settings.decoderPreference,
    };

    // Pause, mute, and hide native video without collapsing layout box
    try {
      video.pause();
    } catch {
      // Ignore pause error
    }
    video.muted = true;
    video.style.visibility = 'hidden';
    video.style.pointerEvents = 'none';

    const host = document.createElement('div');
    host.dataset.vidmorphOverlay = videoId;
    host.style.position = 'absolute';
    host.style.zIndex = '2147483640';
    host.style.pointerEvents = 'auto';
    host.style.overflow = 'hidden';
    host.style.background = '#000';

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host {
        display: block;
        box-sizing: border-box;
      }
      iframe {
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
        background: #000;
      }
    `;
    const iframe = document.createElement('iframe');
    iframe.src = chrome.runtime.getURL('src/player/index.html');
    iframe.allow = 'autoplay; fullscreen';
    iframe.setAttribute('allowfullscreen', 'true');
    shadow.append(style, iframe);
    document.documentElement.appendChild(host);

    const nonce = generateNonce();
    let rafPending = false;
    const syncRect = () => {
      rafPending = false;
      if (!video.isConnected) {
        this.unmount(videoId);
        return;
      }
      const rect = video.getBoundingClientRect();
      const computed = getComputedStyle(video);
      if (rect.width < 2 || rect.height < 2 || computed.display === 'none') {
        host.style.display = 'none';
        return;
      }
      host.style.display = 'block';
      host.style.left = `${rect.left + window.scrollX}px`;
      host.style.top = `${rect.top + window.scrollY}px`;
      host.style.width = `${rect.width}px`;
      host.style.height = `${rect.height}px`;
      host.style.borderRadius = computed.borderRadius;
    };

    const scheduleSync = () => {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(syncRect);
    };

    const resizeObserver = new ResizeObserver(scheduleSync);
    resizeObserver.observe(video);

    const mutationObserver = new MutationObserver(scheduleSync);
    mutationObserver.observe(video, {
      attributes: true,
      attributeFilter: ['style', 'class', 'width', 'height'],
    });

    window.addEventListener('scroll', scheduleSync, { capture: true, passive: true });
    window.addEventListener('resize', scheduleSync, { passive: true });

    let blobChannel: MessageChannel | undefined;
    if (initialState.isBlobUrl) {
      blobChannel = this.createBlobChannel(src);
    }

    const active: ActiveOverlay = {
      videoId,
      video,
      host,
      iframe,
      nonce,
      originalVisibility,
      originalPointerEvents,
      originalMuted,
      resizeObserver,
      mutationObserver,
      blobChannel,
      cleanupListeners: () => {
        window.removeEventListener('scroll', scheduleSync, { capture: true });
        window.removeEventListener('resize', scheduleSync);
      },
    };

    // Store initialState temporarily on host dataset via closure map
    this.pendingInitStates.set(nonce, initialState);
    this.overlays.set(videoId, active);
    syncRect();
    this.onBadgeChangeCallback?.(this.overlays.size);
  }

  private readonly pendingInitStates = new Map<string, InitialVideoState>();

  private createBlobChannel(blobUrl: string): MessageChannel {
    const channel = new MessageChannel();
    let cachedBlobPromise: Promise<Blob> | null = null;

    const getBlob = () => {
      if (!cachedBlobPromise) {
        cachedBlobPromise = fetch(blobUrl).then((r) => r.blob());
      }
      return cachedBlobPromise;
    };

    channel.port1.onmessage = async (event: MessageEvent<BlobPortRequest>) => {
      const req = event.data;
      try {
        const blob = await getBlob();
        if (req.type === 'OPEN') {
          channel.port1.postMessage({
            type: 'OPEN_OK',
            id: req.id,
            size: blob.size,
          } satisfies BlobPortResponse);
        } else if (req.type === 'READ_RANGE') {
          const end = Math.min(req.end, blob.size);
          const slice = await blob.slice(req.start, end).arrayBuffer();
          channel.port1.postMessage(
            {
              type: 'READ_OK',
              id: req.id,
              buffer: slice,
              totalSize: blob.size,
            } satisfies BlobPortResponse,
            [slice],
          );
        }
      } catch (err) {
        channel.port1.postMessage({
          type: 'ERROR',
          id: req.id,
          message: err instanceof Error ? err.message : String(err),
        } satisfies BlobPortResponse);
      }
    };
    channel.port1.start();
    return channel;
  }

  private handleWindowMessage = (event: MessageEvent<OverlayMessage>): void => {
    if (event.origin !== this.extensionOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    for (const overlay of this.overlays.values()) {
      if (event.source !== overlay.iframe.contentWindow) continue;

      if (msg.type === 'IFRAME_READY') {
        const initState = this.pendingInitStates.get(overlay.nonce);
        if (!initState) return;
        this.pendingInitStates.delete(overlay.nonce);

        const initMsg: OverlayMessage = {
          type: 'INIT_PLAYER',
          nonce: overlay.nonce,
          payload: initState,
        };
        if (overlay.blobChannel) {
          overlay.iframe.contentWindow?.postMessage(initMsg, this.extensionOrigin, [
            overlay.blobChannel.port2,
          ]);
        } else {
          overlay.iframe.contentWindow?.postMessage(initMsg, this.extensionOrigin);
        }
        return;
      }

      if (msg.type === 'RESTORE_NATIVE' && msg.nonce === overlay.nonce) {
        this.unmount(overlay.videoId);
        this.onRestoreCallback?.(overlay.videoId);
        return;
      }
    }
  };

  broadcastSettings(settings: ExtensionSettings): void {
    for (const overlay of this.overlays.values()) {
      overlay.iframe.contentWindow?.postMessage(
        {
          type: 'SETTINGS_CHANGE',
          nonce: overlay.nonce,
          settings,
        } satisfies OverlayMessage,
        this.extensionOrigin,
      );
    }
  }

  unmount(videoId: string): void {
    const overlay = this.overlays.get(videoId);
    if (!overlay) return;

    this.overlays.delete(videoId);
    this.pendingInitStates.delete(overlay.nonce);
    overlay.resizeObserver.disconnect();
    overlay.mutationObserver.disconnect();
    overlay.cleanupListeners();
    overlay.blobChannel?.port1.close();
    overlay.host.remove();

    overlay.video.style.visibility = overlay.originalVisibility;
    overlay.video.style.pointerEvents = overlay.originalPointerEvents;
    overlay.video.muted = overlay.originalMuted;

    this.onBadgeChangeCallback?.(this.overlays.size);
  }

  unmountAll(): void {
    for (const videoId of Array.from(this.overlays.keys())) {
      this.unmount(videoId);
    }
  }

  destroy(): void {
    this.unmountAll();
    window.removeEventListener('message', this.handleWindowMessage);
  }
}
