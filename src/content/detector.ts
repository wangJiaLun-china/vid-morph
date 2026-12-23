import { probeMediaBuffer, probeTailBuffer } from '../core/probe/hevc-probe';
import type {
  ExtensionSettings,
  PageVideoSummary,
  ProbeResult,
  RuntimeMessage,
} from '../shared/types';
import { OverlayManager } from './overlay-manager';

interface TrackedVideo {
  id: string;
  element: HTMLVideoElement;
  lastProbedSrc: string;
  isHevcDetected: boolean;
  restoredManually: boolean;
  zeroDimTimer: number | null;
  cleanup: () => void;
}

export class VideoDetector {
  private readonly tracked = new Map<HTMLVideoElement, TrackedVideo>();
  private readonly byId = new Map<string, TrackedVideo>();
  private readonly overlayManager: OverlayManager;
  private readonly onVideosChanged?: (videos: PageVideoSummary[]) => void;
  private settings: ExtensionSettings;
  private hostEnabled = true;
  private domObserver: MutationObserver | null = null;
  private shadowObservers: MutationObserver[] = [];
  private observedShadowRoots = new WeakSet<ShadowRoot>();
  private reportTimer: number | null = null;
  private nextVideoSeq = 1;

  constructor(
    initialSettings: ExtensionSettings,
    hostEnabled: boolean,
    overlayManager: OverlayManager,
    onVideosChanged?: (videos: PageVideoSummary[]) => void,
  ) {
    this.settings = initialSettings;
    this.hostEnabled = hostEnabled;
    this.overlayManager = overlayManager;
    this.onVideosChanged = onVideosChanged;
  }

  private observeShadowRoot(shadow: ShadowRoot): void {
    if (this.observedShadowRoots.has(shadow)) return;
    this.observedShadowRoots.add(shadow);

    const observer = new MutationObserver((mutations) => {
      this.handleMutations(mutations);
    });
    observer.observe(shadow, {
      childList: true,
      subtree: true,
    });
    this.shadowObservers.push(observer);
  }

  private collectVideosFromRoot(root: Document | ShadowRoot | Element): HTMLVideoElement[] {
    const found: HTMLVideoElement[] = [];
    const stack: Array<Document | ShadowRoot | Element> = [root];

    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (curr.nodeName === 'VIDEO') {
        found.push(curr as HTMLVideoElement);
      }
      if (curr instanceof Element && curr.shadowRoot) {
        this.observeShadowRoot(curr.shadowRoot);
        stack.push(curr.shadowRoot);
      }
      const children = curr.children;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
    return found;
  }

  private handleMutations(mutations: MutationRecord[]): void {
    let changed = false;
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node instanceof Element || node instanceof ShadowRoot) {
          const videos = this.collectVideosFromRoot(node);
          for (const v of videos) {
            if (!this.tracked.has(v)) {
              this.attachVideo(v);
              changed = true;
            }
          }
        }
      }
      for (const node of m.removedNodes) {
        if (node.nodeName === 'VIDEO') {
          this.detachVideo(node as HTMLVideoElement);
          changed = true;
        } else if (node instanceof Element) {
          for (const v of node.querySelectorAll('video')) {
            this.detachVideo(v);
            changed = true;
          }
        }
      }
    }
    if (changed) {
      this.scheduleReport();
    }
  }

  start(): void {
    this.rescan();

    this.domObserver = new MutationObserver((mutations) => {
      this.handleMutations(mutations);
    });

    if (document.documentElement) {
      this.domObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
    this.scheduleReport();
  }

  rescan(): void {
    for (const [el] of Array.from(this.tracked.entries())) {
      if (!el.isConnected) {
        this.detachVideo(el);
      }
    }
    const videos = this.collectVideosFromRoot(document);
    for (const video of videos) {
      this.attachVideo(video);
    }
  }

  private scheduleReport(): void {
    if (!this.onVideosChanged) return;
    if (this.reportTimer !== null) {
      clearTimeout(this.reportTimer);
    }
    this.reportTimer = window.setTimeout(() => {
      this.reportTimer = null;
      this.onVideosChanged?.(this.buildSummaryList());
    }, 150);
  }

  updateConfig(settings: ExtensionSettings, hostEnabled: boolean): void {
    this.settings = settings;
    this.hostEnabled = hostEnabled;
    this.overlayManager.broadcastSettings(settings);

    if (!hostEnabled) {
      this.overlayManager.unmountAll();
      this.scheduleReport();
      return;
    }

    if (settings.takeoverMode === 'always-hevc') {
      for (const tv of this.tracked.values()) {
        if (!tv.restoredManually && !this.overlayManager.hasOverlay(tv.id)) {
          void this.evaluateVideo(tv, 'always');
        }
      }
    }
  }

  markRestoredManually(videoId: string): void {
    const tv = this.byId.get(videoId);
    if (tv) {
      tv.restoredManually = true;
    }
    this.scheduleReport();
  }

  private buildSummaryList(): PageVideoSummary[] {
    const list: PageVideoSummary[] = [];
    for (const tv of this.tracked.values()) {
      const rect = tv.element.getBoundingClientRect();
      list.push({
        id: tv.id,
        src: this.resolveVideoSrc(tv.element),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        videoWidth: tv.element.videoWidth,
        videoHeight: tv.element.videoHeight,
        takenOver: this.overlayManager.hasOverlay(tv.id),
        isHevcDetected: tv.isHevcDetected,
        errorCode: tv.element.error?.code ?? null,
      });
    }
    return list;
  }

  getPageSummaries(): PageVideoSummary[] {
    this.rescan();
    return this.buildSummaryList();
  }

  async manualTakeover(targetIdOrSrc: string): Promise<boolean> {
    this.rescan();
    let target: TrackedVideo | undefined;
    if (targetIdOrSrc === 'active') {
      target = Array.from(this.tracked.values()).find((tv) => {
        const rect = tv.element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
    } else if (targetIdOrSrc.startsWith('src:')) {
      const url = targetIdOrSrc.slice(4);
      target = Array.from(this.tracked.values()).find(
        (tv) => this.resolveVideoSrc(tv.element) === url,
      );
    } else {
      target = this.byId.get(targetIdOrSrc);
    }

    if (!target) return false;
    const src = this.resolveVideoSrc(target.element);
    if (!src) return false;

    target.restoredManually = false;
    target.isHevcDetected = true;
    this.overlayManager.mount(target.id, target.element, src, this.settings);
    this.scheduleReport();
    return true;
  }

  restoreVideo(videoId: string): void {
    this.markRestoredManually(videoId);
    this.overlayManager.unmount(videoId);
    this.scheduleReport();
  }

  private resolveVideoSrc(video: HTMLVideoElement): string {
    if (video.currentSrc) return video.currentSrc;
    if (video.src) return video.src;
    const sourceEl = video.querySelector('source[src]');
    return sourceEl?.getAttribute('src')
      ? new URL(sourceEl.getAttribute('src')!, document.baseURI).href
      : '';
  }

  private attachVideo(video: HTMLVideoElement): void {
    if (this.tracked.has(video)) return;
    const id = `vm-video-${this.nextVideoSeq++}`;

    const tv: TrackedVideo = {
      id,
      element: video,
      lastProbedSrc: '',
      isHevcDetected: false,
      restoredManually: false,
      zeroDimTimer: null,
      cleanup: () => {},
    };

    const onError = () => {
      this.scheduleReport();
      const code = video.error?.code;
      if (code === 3 || code === 4 || !code) {
        void this.evaluateVideo(tv, 'failure');
      }
    };

    const onZeroDimCheck = () => {
      this.scheduleReport();
      if (tv.zeroDimTimer !== null) {
        clearTimeout(tv.zeroDimTimer);
      }
      if (video.videoWidth === 0 && video.videoHeight === 0 && video.readyState >= 1) {
        tv.zeroDimTimer = window.setTimeout(() => {
          tv.zeroDimTimer = null;
          if (video.videoWidth === 0 && video.videoHeight === 0) {
            void this.evaluateVideo(tv, 'failure');
          }
        }, 400);
      }
    };

    const onLoadStart = () => {
      tv.restoredManually = false;
      tv.isHevcDetected = false;
      this.scheduleReport();
      if (this.settings.takeoverMode === 'always-hevc') {
        void this.evaluateVideo(tv, 'always');
      }
    };

    video.addEventListener('error', onError, true);
    video.addEventListener('loadedmetadata', onZeroDimCheck);
    video.addEventListener('loadeddata', onZeroDimCheck);
    video.addEventListener('playing', onZeroDimCheck);
    video.addEventListener('loadstart', onLoadStart);

    const sourceEls = video.querySelectorAll('source');
    const onSourceError = () => {
      this.scheduleReport();
      void this.evaluateVideo(tv, 'failure');
    };
    sourceEls.forEach((s) => s.addEventListener('error', onSourceError));

    tv.cleanup = () => {
      if (tv.zeroDimTimer !== null) clearTimeout(tv.zeroDimTimer);
      video.removeEventListener('error', onError, true);
      video.removeEventListener('loadedmetadata', onZeroDimCheck);
      video.removeEventListener('loadeddata', onZeroDimCheck);
      video.removeEventListener('playing', onZeroDimCheck);
      video.removeEventListener('loadstart', onLoadStart);
      sourceEls.forEach((s) => s.removeEventListener('error', onSourceError));
    };

    this.tracked.set(video, tv);
    this.byId.set(id, tv);

    if (video.error && (video.error.code === 3 || video.error.code === 4)) {
      void this.evaluateVideo(tv, 'failure');
    } else if (video.readyState >= 1 && video.videoWidth === 0 && video.videoHeight === 0) {
      onZeroDimCheck();
    } else if (this.settings.takeoverMode === 'always-hevc' && this.resolveVideoSrc(video)) {
      void this.evaluateVideo(tv, 'always');
    }
  }

  private detachVideo(video: HTMLVideoElement): void {
    const tv = this.tracked.get(video);
    if (!tv) return;
    tv.cleanup();
    this.tracked.delete(video);
    this.byId.delete(tv.id);
    this.overlayManager.unmount(tv.id);
  }

  private async evaluateVideo(tv: TrackedVideo, trigger: 'failure' | 'always'): Promise<void> {
    if (!this.hostEnabled || tv.restoredManually || this.overlayManager.hasOverlay(tv.id)) {
      return;
    }
    if (trigger === 'always' && this.settings.takeoverMode !== 'always-hevc') {
      return;
    }

    const src = this.resolveVideoSrc(tv.element);
    if (!src) return;
    if (tv.lastProbedSrc === src && !tv.isHevcDetected) return;

    tv.lastProbedSrc = src;
    const probe = await this.probeSrc(src);
    if (!probe.isHevc) return;

    tv.isHevcDetected = true;
    if (!this.hostEnabled || tv.restoredManually || this.overlayManager.hasOverlay(tv.id)) {
      return;
    }
    this.overlayManager.mount(tv.id, tv.element, src, this.settings);
    this.scheduleReport();
  }

  private async probeSrc(src: string): Promise<ProbeResult> {
    if (src.startsWith('blob:')) {
      return this.probeLocalBlobUrl(src);
    }
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(
        { type: 'PROBE_VIDEO_URL', url: src } satisfies RuntimeMessage,
        (res: ProbeResult | undefined) => {
          if (chrome.runtime.lastError || !res) {
            resolve({ isMp4OrMov: false, isHevc: false });
          } else {
            resolve(res);
          }
        },
      );
    });
  }

  private async probeLocalBlobUrl(blobUrl: string): Promise<ProbeResult> {
    try {
      const resp = await fetch(blobUrl);
      const blob = await resp.blob();
      const head = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
      const res = probeMediaBuffer(head, undefined, 0);
      if (res.isHevc) return res;
      if (res.needsTailRange && res.isMp4OrMov && blob.size > 65536) {
        const tailStart =
          res.moovOffset !== undefined ? res.moovOffset : Math.max(0, blob.size - 131072);
        const tail = new Uint8Array(
          await blob.slice(tailStart, Math.min(blob.size, tailStart + 131072)).arrayBuffer(),
        );
        return probeTailBuffer(tail);
      }
      return res;
    } catch {
      return { isMp4OrMov: false, isHevc: false };
    }
  }

  destroy(): void {
    if (this.reportTimer !== null) {
      clearTimeout(this.reportTimer);
      this.reportTimer = null;
    }
    this.domObserver?.disconnect();
    this.domObserver = null;
    for (const obs of this.shadowObservers) {
      obs.disconnect();
    }
    this.shadowObservers = [];
    for (const tv of this.tracked.values()) {
      tv.cleanup();
    }
    this.tracked.clear();
    this.byId.clear();
  }
}
