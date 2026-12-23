import type { ExtensionSettings } from './types';

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: true,
  heicEnabled: true,
  decoderPreference: 'auto',
  takeoverMode: 'on-failure',
  disabledHosts: [],
};

const STORAGE_KEY = 'vidmorph_settings';

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.sync || chrome.storage?.local);
}

function getStorageArea(): chrome.storage.StorageArea {
  return chrome.storage.sync ?? chrome.storage.local;
}

export async function getSettings(): Promise<ExtensionSettings> {
  if (!hasChromeStorage()) {
    return { ...DEFAULT_SETTINGS };
  }
  return new Promise((resolve) => {
    getStorageArea().get([STORAGE_KEY], (result) => {
      const stored = result?.[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
      resolve({
        ...DEFAULT_SETTINGS,
        ...stored,
        heicEnabled: stored?.heicEnabled ?? DEFAULT_SETTINGS.heicEnabled,
        disabledHosts: Array.isArray(stored?.disabledHosts) ? stored.disabledHosts : [],
      });
    });
  });
}

export async function saveSettings(partial: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await getSettings();
  const next: ExtensionSettings = {
    ...current,
    ...partial,
    disabledHosts: Array.isArray(partial.disabledHosts)
      ? partial.disabledHosts
      : current.disabledHosts,
  };
  if (hasChromeStorage()) {
    await new Promise<void>((resolve) => {
      getStorageArea().set({ [STORAGE_KEY]: next }, () => resolve());
    });
  }
  return next;
}

export function isHostEnabled(settings: ExtensionSettings, hostname: string): boolean {
  if (!settings.enabled) return false;
  if (!hostname) return true;
  const normalized = hostname.toLowerCase();
  return !settings.disabledHosts.some((h) => h.toLowerCase() === normalized);
}

export function subscribeSettings(cb: (settings: ExtensionSettings) => void): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) {
    return () => {};
  }
  const listener = (
    changes: { [key: string]: chrome.storage.StorageChange },
    areaName: string,
  ) => {
    if ((areaName === 'sync' || areaName === 'local') && changes[STORAGE_KEY]) {
      const stored = changes[STORAGE_KEY].newValue as Partial<ExtensionSettings> | undefined;
      cb({
        ...DEFAULT_SETTINGS,
        ...stored,
        heicEnabled: stored?.heicEnabled ?? DEFAULT_SETTINGS.heicEnabled,
        disabledHosts: Array.isArray(stored?.disabledHosts) ? stored.disabledHosts : [],
      });
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
