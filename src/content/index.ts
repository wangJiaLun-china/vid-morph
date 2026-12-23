import { getSettings, isHostEnabled, subscribeSettings } from '../shared/storage';
import type { PageVideoSummary, RuntimeMessage } from '../shared/types';
import { VideoDetector } from './detector';
import { HeicImageDetector } from './heic-detector';
import { OverlayManager } from './overlay-manager';

declare global {
  interface Window {
    __vidmorphInitialized?: boolean;
  }
}

function reportFrameVideos(videos: PageVideoSummary[]): void {
  try {
    chrome.runtime.sendMessage(
      { type: 'REPORT_FRAME_VIDEOS', videos } satisfies RuntimeMessage,
      () => void chrome.runtime.lastError,
    );
  } catch {
    // Ignore context invalidated
  }
}

async function bootstrap(): Promise<void> {
  if (window.__vidmorphInitialized) {
    return;
  }
  window.__vidmorphInitialized = true;

  const settings = await getSettings();
  const hostname = window.location.hostname;
  let hostEnabled = isHostEnabled(settings, hostname);

  let detector: VideoDetector | null = null;
  let heicDetector: HeicImageDetector | null = null;

  const overlayManager = new OverlayManager({
    onRestore: (videoId) => {
      detector?.markRestoredManually(videoId);
    },
    onBadgeChange: (count) => {
      chrome.runtime.sendMessage(
        {
          type: 'UPDATE_TAB_BADGE',
          count,
        } satisfies RuntimeMessage,
        () => void chrome.runtime.lastError,
      );
    },
  });

  detector = new VideoDetector(settings, hostEnabled, overlayManager, (videos) => {
    reportFrameVideos(videos);
  });
  detector.start();
  reportFrameVideos(detector.getPageSummaries());

  heicDetector = new HeicImageDetector(settings, hostEnabled);
  heicDetector.start();

  subscribeSettings((nextSettings) => {
    hostEnabled = isHostEnabled(nextSettings, hostname);
    detector?.updateConfig(nextSettings, hostEnabled);
    heicDetector?.updateConfig(nextSettings, hostEnabled);
  });

  chrome.runtime.onMessage.addListener(
    (message: RuntimeMessage, _sender, sendResponse): boolean | undefined => {
      if (message.type === 'GET_PAGE_VIDEOS') {
        const summaries = detector?.getPageSummaries() ?? [];
        reportFrameVideos(summaries);
        sendResponse(summaries);
        return false;
      }
      if (message.type === 'TAKEOVER_VIDEO') {
        detector?.manualTakeover(message.videoId).then((ok) => sendResponse({ ok }));
        return true;
      }
      if (message.type === 'RESTORE_VIDEO') {
        detector?.restoreVideo(message.videoId);
        sendResponse({ ok: true });
        return false;
      }
      if (message.type === 'SETTINGS_UPDATED') {
        hostEnabled = isHostEnabled(message.settings, hostname);
        detector?.updateConfig(message.settings, hostEnabled);
        heicDetector?.updateConfig(message.settings, hostEnabled);
        return false;
      }
      return undefined;
    },
  );
}

void bootstrap();
