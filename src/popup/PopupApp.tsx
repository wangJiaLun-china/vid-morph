import React, { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { DEFAULT_SETTINGS, getSettings, isHostEnabled, saveSettings } from '../shared/storage';
import type {
  DecoderPreference,
  ExtensionSettings,
  RuntimeMessage,
  TakeoverMode,
} from '../shared/types';

export const PopupApp: React.FC = () => {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [hostname, setHostname] = useState('');
  const [activeTabId, setActiveTabId] = useState<number | null>(null);

  useEffect(() => {
    void getSettings().then(setSettings);

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab?.id) return;
      setActiveTabId(tab.id);
      if (tab.url) {
        try {
          setHostname(new URL(tab.url).hostname);
        } catch {
          setHostname('');
        }
      }
    });
  }, []);

  const updateSettings = async (partial: Partial<ExtensionSettings>) => {
    const next = await saveSettings(partial);
    setSettings(next);
    if (activeTabId !== null) {
      chrome.tabs.sendMessage(
        activeTabId,
        { type: 'SETTINGS_UPDATED', settings: next } satisfies RuntimeMessage,
        () => void chrome.runtime.lastError,
      );
    }
  };

  const siteEnabled = isHostEnabled(settings, hostname);

  const toggleCurrentSite = () => {
    if (!hostname) return;
    const lower = hostname.toLowerCase();
    const disabled = settings.disabledHosts.filter((h) => h.toLowerCase() !== lower);
    if (siteEnabled) {
      disabled.push(lower);
    }
    void updateSettings({ disabledHosts: disabled });
  };

  const openStandalone = () => {
    chrome.runtime.sendMessage({ type: 'OPEN_STANDALONE_PLAYER' } satisfies RuntimeMessage);
  };

  return (
    <div className="popup-container">
      <div className="popup-header">
        <div className="popup-title">
          <div className="popup-logo">265</div>
          <div>
            <div className="popup-name">VidMorph</div>
            <div className="popup-sub">H.265 视频 · HEIC 图片</div>
          </div>
        </div>
        <input
          type="checkbox"
          className="popup-toggle"
          checked={settings.enabled}
          onChange={(e) => void updateSettings({ enabled: e.target.checked })}
          title="全局启用 VidMorph"
        />
      </div>

      {hostname && (
        <div className="popup-card">
          <div className="popup-row">
            <div style={{ minWidth: 0 }}>
              <div className="popup-label">当前站点</div>
              <div className="popup-host" title={hostname}>
                {hostname}
              </div>
            </div>
            <input
              type="checkbox"
              className="popup-toggle"
              checked={siteEnabled}
              disabled={!settings.enabled}
              onChange={toggleCurrentSite}
            />
          </div>
        </div>
      )}

      <div className="popup-card">
        <div className="popup-section-label">解码引擎</div>
        <div className="segmented" role="group" aria-label="解码引擎">
          {(
            [
              { value: 'auto', label: '自动' },
              { value: 'webcodecs', label: '硬解优先' },
              { value: 'wasm', label: 'WASM 软解' },
            ] as Array<{ value: DecoderPreference; label: string }>
          ).map((item) => (
            <button
              key={item.value}
              type="button"
              className={`segmented-btn ${settings.decoderPreference === item.value ? 'active' : ''}`}
              onClick={() => void updateSettings({ decoderPreference: item.value })}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="popup-section-label" style={{ marginTop: 2 }}>
          接管策略
        </div>
        <div className="segmented" role="group" aria-label="接管策略">
          {(
            [
              { value: 'on-failure', label: '失败/无画面时' },
              { value: 'always-hevc', label: '全部 H.265' },
            ] as Array<{ value: TakeoverMode; label: string }>
          ).map((item) => (
            <button
              key={item.value}
              type="button"
              className={`segmented-btn ${settings.takeoverMode === item.value ? 'active' : ''}`}
              onClick={() => void updateSettings({ takeoverMode: item.value })}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="popup-row" style={{ marginTop: 4, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,0.06)' }}>
          <div className="popup-section-label">自动修复网页 HEIC 图片</div>
          <input
            type="checkbox"
            className="popup-toggle"
            checked={settings.heicEnabled}
            disabled={!settings.enabled}
            onChange={(e) => void updateSettings({ heicEnabled: e.target.checked })}
            title="自动解码并显示网页中无法加载的 HEIC/HEIF 图片"
          />
        </div>
      </div>

      <button type="button" className="popup-footer-btn" onClick={openStandalone}>
        <ExternalLink size={13} />
        打开本地查看器（H.265 / HEIC）
      </button>
    </div>
  );
};
