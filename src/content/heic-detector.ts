import type {
  ExtensionSettings,
  HeicDecodeResponse,
  RuntimeMessage,
} from '../shared/types';

function hasExplicitHeicExtension(url: string): boolean {
  try {
    const parsed = new URL(url, document.baseURI);
    const p = parsed.pathname.toLowerCase();
    return p.endsWith('.heic') || p.endsWith('.heif');
  } catch {
    return false;
  }
}

function resolveAbsoluteUrl(raw: string): string {
  if (!raw) return '';
  try {
    return new URL(raw, document.baseURI).href;
  } catch {
    return '';
  }
}

function isHttpUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://');
}

function dataUrlToBlobUrl(dataUrl: string): string | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  try {
    const mime = match[1];
    const bin = atob(match[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mime });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export class HeicImageDetector {
  private settings: ExtensionSettings;
  private hostEnabled: boolean;
  private domObserver: MutationObserver | null = null;
  private shadowObservers: MutationObserver[] = [];
  private observedShadowRoots = new WeakSet<ShadowRoot>();
  private cleanupHooks: Array<() => void> = [];

  private readonly attemptedUrls = new WeakMap<HTMLImageElement, string>();
  private readonly watchedImages = new WeakSet<HTMLImageElement>();
  private readonly retryCounts = new WeakMap<HTMLImageElement, number>();
  private readonly blobFailFallbacks = new WeakMap<HTMLImageElement, string>();
  private readonly bgAttemptedUrls = new WeakMap<HTMLElement, string>();
  private readonly activeObjectUrls = new Map<Element, string>();
  private readonly pendingTimers = new Set<number>();
  private destroyed = false;

  constructor(initialSettings: ExtensionSettings, hostEnabled: boolean) {
    this.settings = initialSettings;
    this.hostEnabled = hostEnabled;
  }

  private isActive(): boolean {
    return !this.destroyed && this.settings.enabled && this.settings.heicEnabled && this.hostEnabled;
  }

  start(): void {
    const onCaptureError = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLImageElement) {
        const fallbackDataUrl = this.blobFailFallbacks.get(target);
        if (fallbackDataUrl && target.src.startsWith('blob:')) {
          this.blobFailFallbacks.delete(target);
          this.revokeForElement(target);
          target.src = fallbackDataUrl;
          return;
        }
        if (this.isActive()) {
          void this.handleImage(target, true);
        }
      }
    };

    const onDocumentClick = (event: MouseEvent) => {
      if (
        !this.isActive() ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.hasAttribute('download')) return;

      const href = resolveAbsoluteUrl(anchor.getAttribute('href') ?? '');
      if (!isHttpUrl(href) || !hasExplicitHeicExtension(href)) return;

      event.preventDefault();
      try {
        chrome.runtime.sendMessage(
          { type: 'OPEN_STANDALONE_PLAYER', url: href } satisfies RuntimeMessage,
          () => void chrome.runtime.lastError,
        );
      } catch {
        // Ignore extension context invalidated
      }
    };

    document.addEventListener('error', onCaptureError, true);
    document.addEventListener('click', onDocumentClick, false);
    this.cleanupHooks.push(() => {
      document.removeEventListener('error', onCaptureError, true);
      document.removeEventListener('click', onDocumentClick, false);
    });

    this.domObserver = new MutationObserver((mutations) => {
      this.handleMutations(mutations);
    });
    if (document.documentElement) {
      this.domObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'srcset', 'style', 'lazy'],
      });
    }

    if (this.isActive()) {
      this.scanRoot(document);
    }

    // Re-scan once after initial SPA hydration in case images rendered asynchronously
    const rescanTimer = window.setTimeout(() => {
      this.pendingTimers.delete(rescanTimer);
      if (this.isActive()) {
        this.scanRoot(document);
      }
    }, 1000);
    this.pendingTimers.add(rescanTimer);
  }

  updateConfig(nextSettings: ExtensionSettings, nextHostEnabled: boolean): void {
    const wasActive = this.isActive();
    this.settings = nextSettings;
    this.hostEnabled = nextHostEnabled;
    if (this.isActive() && !wasActive) {
      this.scanRoot(document);
    }
  }

  private observeShadowRoot(shadow: ShadowRoot): void {
    if (this.observedShadowRoots.has(shadow)) return;
    this.observedShadowRoots.add(shadow);

    const onShadowError = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLImageElement && this.isActive()) {
        void this.handleImage(target, true);
      }
    };
    shadow.addEventListener('error', onShadowError, true);

    const observer = new MutationObserver((mutations) => {
      this.handleMutations(mutations);
    });
    observer.observe(shadow, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcset', 'style', 'lazy'],
    });
    this.shadowObservers.push(observer);
    this.cleanupHooks.push(() => {
      shadow.removeEventListener('error', onShadowError, true);
    });
  }

  private handleMutations(mutations: MutationRecord[]): void {
    if (!this.isActive() || typeof Element === 'undefined') return;
    for (const m of mutations) {
      if (m.type === 'attributes') {
        const target = m.target;
        if (target instanceof HTMLImageElement) {
          if (
            target.dataset.vidmorphHeicState === 'done' &&
            !target.src.startsWith('blob:') &&
            !target.src.startsWith('data:')
          ) {
            delete target.dataset.vidmorphHeicState;
            delete target.dataset.vidmorphHeicSrc;
          }
          void this.handleImage(target, false);
        } else if (target instanceof HTMLElement) {
          void this.handleBackgroundElement(target);
        }
        continue;
      }

      for (const node of m.addedNodes) {
        if (node instanceof Element || node instanceof ShadowRoot) {
          this.scanRoot(node);
        }
      }
      for (const node of m.removedNodes) {
        if (node instanceof Element) {
          this.cleanupRemovedSubtree(node);
        }
      }
    }
  }

  private cleanupRemovedSubtree(root: Element): void {
    this.revokeForElement(root);
    for (const child of root.querySelectorAll('img, [data-vidmorph-heic-src]')) {
      this.revokeForElement(child);
    }
  }

  private revokeForElement(el: Element): void {
    const url = this.activeObjectUrls.get(el);
    if (url) {
      URL.revokeObjectURL(url);
      this.activeObjectUrls.delete(el);
    }
  }

  scanRoot(root: Document | ShadowRoot | Element): void {
    if (!this.isActive()) return;
    const stack: Array<Document | ShadowRoot | Element> = [root];

    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (curr instanceof HTMLImageElement) {
        void this.handleImage(curr, false);
      } else if (curr instanceof HTMLElement) {
        const inlineStyle = curr.getAttribute('style');
        if (inlineStyle && inlineStyle.toLowerCase().includes('.hei')) {
          void this.handleBackgroundElement(curr);
        }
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
  }

  private resolveImageSrc(img: HTMLImageElement): string {
    const candidate = img.currentSrc || img.src || img.getAttribute('src') || '';
    if (!candidate) return '';
    return resolveAbsoluteUrl(candidate);
  }

  private requestDecode(url: string): Promise<HeicDecodeResponse> {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'DECODE_HEIC_URL', url } satisfies RuntimeMessage,
          (res: HeicDecodeResponse | undefined) => {
            if (chrome.runtime.lastError || !res) {
              resolve({ ok: false, error: chrome.runtime.lastError?.message });
            } else {
              resolve(res);
            }
          },
        );
      } catch {
        resolve({ ok: false, error: 'Runtime message failed' });
      }
    });
  }

  private async handleImage(
    img: HTMLImageElement,
    fromErrorEvent: boolean,
    overrideUrl?: string,
  ): Promise<void> {
    if (!this.isActive()) return;
    if (img.dataset.vidmorphHeicState === 'done') return;

    const url = overrideUrl ?? this.resolveImageSrc(img);
    if (!isHttpUrl(url)) return;
    if (this.attemptedUrls.get(img) === url) return;

    const explicitHeic = hasExplicitHeicExtension(url);
    const brokenImg = img.complete && img.naturalWidth === 0;
    if (!fromErrorEvent && !explicitHeic && !brokenImg) {
      if (!this.watchedImages.has(img)) {
        this.watchedImages.add(img);
        img.addEventListener(
          'error',
          () => {
            if (this.isActive()) {
              void this.handleImage(img, true);
            }
          },
          { once: true },
        );
        // Safety check for images whose native decode error happened silently before listener attached
        const checkTimer = window.setTimeout(() => {
          this.pendingTimers.delete(checkTimer);
          if (
            !this.destroyed &&
            this.isActive() &&
            img.isConnected &&
            img.dataset.vidmorphHeicState !== 'done' &&
            img.complete &&
            img.naturalWidth === 0
          ) {
            void this.handleImage(img, true);
          }
        }, 900);
        this.pendingTimers.add(checkTimer);
      }
      return;
    }

    this.attemptedUrls.set(img, url);
    const res = await this.requestDecode(url);
    if (!this.isActive() || !img.isConnected) return;
    if (!res.ok || !res.dataUrl) {
      if (!res.notHeic) {
        const retries = this.retryCounts.get(img) ?? 0;
        if (retries < 2) {
          this.retryCounts.set(img, retries + 1);
          this.attemptedUrls.delete(img);
          const retryTimer = window.setTimeout(() => {
            this.pendingTimers.delete(retryTimer);
            if (this.isActive() && img.isConnected && img.dataset.vidmorphHeicState !== 'done') {
              void this.handleImage(img, true, url);
            }
          }, 600);
          this.pendingTimers.add(retryTimer);
        } else {
          console.warn('[VidMorph HEIC] decode failed:', url, res.error);
        }
      }
      return;
    }

    // Only abort if the image was switched to another HTTP(S) URL that actually loaded cleanly.
    // Do NOT abort when frameworks like vue-lazyload temporarily swap src to a data: placeholder.
    const currentUrl = this.resolveImageSrc(img);
    if (
      currentUrl &&
      currentUrl !== url &&
      currentUrl !== img.dataset.vidmorphHeicSrc &&
      isHttpUrl(currentUrl) &&
      img.complete &&
      img.naturalWidth > 0
    ) {
      return;
    }

    const blobUrl = dataUrlToBlobUrl(res.dataUrl);
    this.revokeForElement(img);
    if (blobUrl) {
      this.activeObjectUrls.set(img, blobUrl);
      this.blobFailFallbacks.set(img, res.dataUrl);
    }

    img.dataset.vidmorphHeicSrc = url;
    img.dataset.vidmorphHeicState = 'done';
    if (img.hasAttribute('lazy')) {
      img.setAttribute('lazy', 'loaded');
    }
    if (img.srcset) {
      img.dataset.vidmorphHeicSrcset = img.srcset;
      img.srcset = '';
    }
    if (img.parentElement?.tagName === 'PICTURE') {
      for (const source of img.parentElement.querySelectorAll('source')) {
        if (source.srcset && hasExplicitHeicExtension(source.srcset.split(/[\s,]+/)[0] ?? '')) {
          source.dataset.vidmorphHeicSrcset = source.srcset;
          source.srcset = '';
        }
      }
    }

    img.src = blobUrl ?? res.dataUrl;
  }

  private async handleBackgroundElement(el: HTMLElement): Promise<void> {
    if (!this.isActive()) return;
    const bg = el.style.backgroundImage;
    if (!bg) return;

    const match = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(bg);
    if (!match?.[2]) return;
    const rawUrl = match[2];
    if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) return;

    const absUrl = resolveAbsoluteUrl(rawUrl);
    if (!isHttpUrl(absUrl) || !hasExplicitHeicExtension(absUrl)) return;
    if (this.bgAttemptedUrls.get(el) === absUrl) return;

    this.bgAttemptedUrls.set(el, absUrl);
    const res = await this.requestDecode(absUrl);
    if (!this.isActive() || !el.isConnected) return;
    if (!res.ok || !res.dataUrl) return;

    const blobUrl = dataUrlToBlobUrl(res.dataUrl);
    this.revokeForElement(el);
    if (blobUrl) {
      this.activeObjectUrls.set(el, blobUrl);
    }
    el.dataset.vidmorphHeicSrc = absUrl;
    el.style.backgroundImage = `url("${blobUrl ?? res.dataUrl}")`;
  }

  destroy(): void {
    this.destroyed = true;
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.domObserver?.disconnect();
    this.domObserver = null;
    for (const obs of this.shadowObservers) {
      obs.disconnect();
    }
    this.shadowObservers = [];
    for (const hook of this.cleanupHooks) {
      hook();
    }
    this.cleanupHooks = [];
    for (const url of this.activeObjectUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.activeObjectUrls.clear();
  }
}
