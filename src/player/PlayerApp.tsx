import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileVideo,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  Settings,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { isHeicBuffer } from '../core/heic/heic-parser';
import {
  VidMorphPlayerEngine,
  type PlayerTelemetry,
} from '../core/player/player-engine';
import type { DecoderPreference, OverlayMessage } from '../shared/types';
import { HeicViewer } from './HeicViewer';

function hasHeicExtension(input: string): boolean {
  const clean = input.split(/[?#]/)[0].toLowerCase();
  return clean.endsWith('.heic') || clean.endsWith('.heif');
}

function hasKnownVideoExtension(input: string): boolean {
  const clean = input.split(/[?#]/)[0].toLowerCase();
  return (
    clean.endsWith('.mp4') ||
    clean.endsWith('.mov') ||
    clean.endsWith('.m4v') ||
    clean.endsWith('.mkv') ||
    clean.endsWith('.flv') ||
    clean.endsWith('.ts') ||
    clean.endsWith('.m3u8')
  );
}

async function sniffFileIsHeic(file: File): Promise<boolean> {
  try {
    const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    return isHeicBuffer(head);
  } catch {
    return hasHeicExtension(file.name);
  }
}

async function sniffUrlIsHeic(url: string): Promise<boolean> {
  if (hasHeicExtension(url)) return true;
  if (hasKnownVideoExtension(url)) return false;
  try {
    const resp = await fetch(url, {
      credentials: 'include',
      headers: { Range: 'bytes=0-4095' },
    });
    if (!resp.ok) return false;
    if (resp.body) {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < 64) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          chunks.push(value);
          total += value.byteLength;
          if (total >= 4096) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const head = new Uint8Array(Math.min(4096, total));
      let wp = 0;
      for (const c of chunks) {
        const take = Math.min(c.byteLength, head.byteLength - wp);
        if (take <= 0) break;
        head.set(c.subarray(0, take), wp);
        wp += take;
      }
      return isHeicBuffer(head);
    }
    return isHeicBuffer(new Uint8Array(await resp.arrayBuffer()));
  } catch {
    return false;
  }
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

const INITIAL_TELEMETRY: PlayerTelemetry = {
  state: 'idle',
  container: 'mp4',
  activeDecoder: 'webcodecs-hw',
  codec: '',
  codecTag: 'hvc1',
  width: 0,
  height: 0,
  bitDepth: 8,
  fps: 0,
  droppedFrames: 0,
  currentTime: 0,
  duration: 0,
  bufferedEnd: 0,
  hasAudio: false,
  audioSupported: true,
};

export const PlayerApp: React.FC = () => {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<VidMorphPlayerEngine | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const nonceRef = useRef<string>('');

  const query = useMemo(() => new URLSearchParams(window.location.search), []);
  const isStandalone = query.get('standalone') === '1' || window.self === window.top;
  const initialQueryUrl = query.get('url') ?? '';

  const [telemetry, setTelemetry] = useState<PlayerTelemetry>(INITIAL_TELEMETRY);
  const [decoderPref, setDecoderPref] = useState<DecoderPreference>('auto');
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [urlInput, setUrlInput] = useState(initialQueryUrl);
  const [dragOver, setDragOver] = useState(false);
  const [heicTarget, setHeicTarget] = useState<{ file?: File; url?: string } | null>(null);

  const settingsRef = useRef({
    decoderPref,
    muted,
    playbackRate,
    volume,
  });
  settingsRef.current = { decoderPref, muted, playbackRate, volume };

  useEffect(() => {
    return () => {
      if (hideTimerRef.current !== null) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
  }, []);

  const scheduleHideControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current !== null) {
      clearTimeout(hideTimerRef.current);
    }
    hideTimerRef.current = window.setTimeout(() => {
      if (telemetry.state === 'playing' && !settingsOpen) {
        setControlsVisible(false);
      }
    }, 2400);
  }, [settingsOpen, telemetry.state]);

  useEffect(() => {
    if (telemetry.state !== 'playing' || settingsOpen) {
      setControlsVisible(true);
    }
  }, [settingsOpen, telemetry.state]);

  const ensureEngine = useCallback(
    (opts?: {
      autoplay?: boolean;
      muted?: boolean;
      loop?: boolean;
      volume?: number;
      playbackRate?: number;
      decoderPreference?: DecoderPreference;
    }) => {
      if (engineRef.current) {
        engineRef.current.destroy();
      }
      const canvas = canvasRef.current!;
      const latest = settingsRef.current;
      const engine = new VidMorphPlayerEngine({
        canvas,
        autoplay: opts?.autoplay ?? true,
        muted: opts?.muted ?? latest.muted,
        loop: opts?.loop ?? false,
        volume: opts?.volume ?? latest.volume,
        playbackRate: opts?.playbackRate ?? latest.playbackRate,
        decoderPreference: opts?.decoderPreference ?? latest.decoderPref,
        onTelemetry: (next) => setTelemetry(next),
      });
      engineRef.current = engine;
      return engine;
    },
    [],
  );

  useEffect(() => {
    if (isStandalone) {
      let cancelled = false;
      if (initialQueryUrl) {
        void sniffUrlIsHeic(initialQueryUrl).then((isHeic) => {
          if (cancelled) return;
          if (isHeic) {
            setHeicTarget({ url: initialQueryUrl });
          } else {
            setHeicTarget(null);
            const engine = ensureEngine({ autoplay: true });
            void engine.loadUrl(initialQueryUrl);
          }
        });
      }
      return () => {
        cancelled = true;
        engineRef.current?.destroy();
        engineRef.current = null;
      };
    }

    const onMessage = (event: MessageEvent<OverlayMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'INIT_PLAYER') {
        nonceRef.current = msg.nonce;
        const p = msg.payload;
        settingsRef.current = {
          decoderPref: p.decoderPreference,
          muted: p.muted,
          volume: p.volume,
          playbackRate: p.playbackRate,
        };
        setDecoderPref(p.decoderPreference);
        setMuted(p.muted);
        setVolume(p.volume);
        setPlaybackRate(p.playbackRate);

        const engine = ensureEngine({
          autoplay: p.autoplay,
          muted: p.muted,
          loop: p.loop,
          volume: p.volume,
          playbackRate: p.playbackRate,
          decoderPreference: p.decoderPreference,
        });

        if (p.isBlobUrl && event.ports[0]) {
          void engine.loadBlobPort(event.ports[0], p.currentTime);
        } else {
          void engine.loadUrl(p.src, p.currentTime);
        }
      } else if (msg.type === 'SETTINGS_CHANGE' && msg.nonce === nonceRef.current) {
        setDecoderPref(msg.settings.decoderPreference);
        void engineRef.current?.setDecoderPreference(msg.settings.decoderPreference);
      }
    };

    window.addEventListener('message', onMessage);
    window.parent.postMessage({ type: 'IFRAME_READY', nonce: '' } satisfies OverlayMessage, '*');

    return () => {
      window.removeEventListener('message', onMessage);
      engineRef.current?.destroy();
      engineRef.current = null;
    };
  }, [ensureEngine, initialQueryUrl, isStandalone]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const togglePlay = useCallback(() => {
    setSettingsOpen(false);
    const engine = engineRef.current;
    if (!engine) return;
    if (telemetry.state === 'playing') {
      void engine.pause();
    } else {
      void engine.play();
    }
    scheduleHideControls();
  }, [scheduleHideControls, telemetry.state]);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    engineRef.current?.setMuted(next);
  }, [muted]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void rootRef.current?.requestFullscreen();
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.code === 'Space' || e.key === 'k') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        void engineRef.current?.seek(telemetry.currentTime + 5);
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        void engineRef.current?.seek(Math.max(0, telemetry.currentTime - 5));
      } else if (e.code === 'ArrowUp') {
        e.preventDefault();
        const nextVol = Math.min(1, volume + 0.1);
        setVolume(nextVol);
        engineRef.current?.setVolume(nextVol);
      } else if (e.code === 'ArrowDown') {
        e.preventDefault();
        const nextVol = Math.max(0, volume - 0.1);
        setVolume(nextVol);
        engineRef.current?.setVolume(nextVol);
      } else if (e.key === 'm' || e.key === 'M') {
        toggleMute();
      } else if (e.key === 'f' || e.key === 'F') {
        toggleFullscreen();
      } else if (e.key === 'Escape') {
        setSettingsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [telemetry.currentTime, toggleFullscreen, toggleMute, togglePlay, volume]);

  const handleSeekClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (telemetry.duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    void engineRef.current?.seek(ratio * telemetry.duration);
  };

  const handleDecoderChange = (pref: DecoderPreference) => {
    setDecoderPref(pref);
    void engineRef.current?.setDecoderPreference(pref);
  };

  const handleRestoreNative = () => {
    if (!nonceRef.current) return;
    window.parent.postMessage(
      { type: 'RESTORE_NATIVE', nonce: nonceRef.current } satisfies OverlayMessage,
      '*',
    );
  };

  const handleLoadUrlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) return;
    if (await sniffUrlIsHeic(trimmed)) {
      engineRef.current?.destroy();
      engineRef.current = null;
      setTelemetry(INITIAL_TELEMETRY);
      setHeicTarget({ url: trimmed });
      return;
    }
    setHeicTarget(null);
    const engine = ensureEngine({ autoplay: true });
    void engine.loadUrl(trimmed);
  };

  const handleFileLoad = async (file: File) => {
    if (await sniffFileIsHeic(file)) {
      engineRef.current?.destroy();
      engineRef.current = null;
      setTelemetry(INITIAL_TELEMETRY);
      setHeicTarget({ file });
      return;
    }
    setHeicTarget(null);
    const engine = ensureEngine({ autoplay: true });
    void engine.loadFile(file);
  };

  const playedPct =
    telemetry.duration > 0
      ? Math.min(100, (telemetry.currentTime / telemetry.duration) * 100)
      : 0;
  const bufferedPct =
    telemetry.duration > 0
      ? Math.min(100, (telemetry.bufferedEnd / telemetry.duration) * 100)
      : 0;

  const isWasm = telemetry.activeDecoder === 'wasm';
  const decoderShort = isWasm ? 'WASM' : 'HW';

  return (
    <div
      ref={rootRef}
      className={`vm-player-root ${controlsVisible ? 'vm-controls-visible' : ''}`}
      onMouseMove={scheduleHideControls}
      onDragOver={(e) => {
        if (!isStandalone) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        if (!isStandalone) return;
        e.preventDefault();
        setDragOver(false);
        const file = e.dataTransfer.files?.[0];
        if (file) void handleFileLoad(file);
      }}
    >
      {heicTarget ? (
        <HeicViewer
          file={heicTarget.file}
          url={heicTarget.url}
          decoderPreference={decoderPref}
          onDecoderChange={setDecoderPref}
          onOpenFile={() => fileInputRef.current?.click()}
        />
      ) : (
        <>
          <canvas ref={canvasRef} className="vm-canvas" onClick={togglePlay} />

      {/* Minimal top bar */}
      <div className="vm-top-bar">
        <div className="vm-status-pill" title="点击右下角设置图标查看详情或切换解码器">
          <span className={`vm-dot ${telemetry.state !== 'idle' ? (isWasm ? 'wasm' : 'hw') : ''}`} />
          <span>H.265</span>
          {telemetry.state !== 'idle' && <span style={{ color: '#a1a1aa' }}>· {decoderShort}</span>}
        </div>

        {isStandalone ? (
          <button
            type="button"
            className="vm-btn-ghost"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={11} />
            打开文件
          </button>
        ) : (
          <button type="button" className="vm-btn-ghost" onClick={handleRestoreNative}>
            <RotateCcw size={11} />
            恢复原生
          </button>
        )}
      </div>

      {/* Standalone empty launcher */}
      {isStandalone && telemetry.state === 'idle' && (
        <div className="vm-center-overlay">
          <div className={`vm-center-card ${dragOver ? 'vm-dragover' : ''}`}>
            <div
              className="vm-drop-zone"
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
              }}
            >
              <FileVideo size={26} color="#e4e4e7" />
              <div style={{ fontSize: 13, fontWeight: 600 }}>拖入或选择 H.265 视频 / HEIC 图片</div>
              <div style={{ fontSize: 11, color: '#71717a' }}>
                支持 MP4 / MOV / MKV / FLV / TS / HLS / HEIC / HEIF
              </div>
            </div>

            <form className="vm-url-form" onSubmit={handleLoadUrlSubmit}>
              <input
                className="vm-url-input"
                type="url"
                placeholder="输入 H.265 视频或 HEIC 图片 URL..."
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
              />
              <button className="vm-primary-btn" type="submit">
                播放
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Subtle center play button when paused / ready / ended */}
      {(telemetry.state === 'ready' || telemetry.state === 'paused' || telemetry.state === 'ended') &&
        !settingsOpen && (
          <div className="vm-center-overlay">
            <button
              type="button"
              className="vm-center-play-btn"
              onClick={togglePlay}
              aria-label="播放"
            >
              <Play size={20} style={{ marginLeft: 2 }} />
            </button>
          </div>
        )}

      {telemetry.state === 'loading' && (
        <div className="vm-center-overlay">
          <div className="vm-spinner" />
        </div>
      )}

      {telemetry.state === 'error' && (
        <div className="vm-center-overlay">
          <div className="vm-center-card">
            <strong style={{ fontSize: 13, color: '#fca5a5' }}>播放失败</strong>
            <p style={{ fontSize: 11, color: '#a1a1aa', wordBreak: 'break-word' }}>
              {telemetry.error}
            </p>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
              <button
                type="button"
                className="vm-primary-btn"
                onClick={() => handleDecoderChange('wasm')}
              >
                切换 WASM 软解
              </button>
              {!isStandalone && (
                <button type="button" className="vm-btn-ghost" onClick={handleRestoreNative}>
                  恢复原生
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Compact settings & diagnostics popover */}
      {settingsOpen && (
        <div className="vm-popover" onClick={(e) => e.stopPropagation()}>
          <div className="vm-popover-group">
            <div className="vm-popover-label">解码引擎</div>
            <div className="vm-seg">
              {(
                [
                  { value: 'auto', label: '自动' },
                  { value: 'webcodecs', label: 'WebCodecs' },
                  { value: 'wasm', label: 'WASM' },
                ] as Array<{ value: DecoderPreference; label: string }>
              ).map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className={`vm-seg-btn ${decoderPref === item.value ? 'active' : ''}`}
                  onClick={() => handleDecoderChange(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="vm-popover-group">
            <div className="vm-popover-label">播放倍速</div>
            <div className="vm-seg">
              {[0.5, 1, 1.25, 1.5, 2].map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`vm-seg-btn ${playbackRate === r ? 'active' : ''}`}
                  onClick={() => {
                    setPlaybackRate(r);
                    engineRef.current?.setPlaybackRate(r);
                  }}
                >
                  {r}x
                </button>
              ))}
            </div>
          </div>

          {telemetry.width > 0 && (
            <div className="vm-popover-meta">
              <span>
                {telemetry.container.toUpperCase()} · {telemetry.codecTag.toUpperCase()} ·{' '}
                {telemetry.bitDepth}-bit · {telemetry.width}×{telemetry.height}
              </span>
              <span>
                当前: {isWasm ? 'WASM 软解' : telemetry.activeDecoder === 'webcodecs-hw' ? 'WebCodecs 硬解' : 'WebCodecs 软解'}
                {telemetry.fps > 0 ? ` · ${Math.round(telemetry.fps)} fps` : ''}
              </span>
              {telemetry.hasAudio && !telemetry.audioSupported && (
                <span style={{ color: '#fbbf24' }}>音轨不受支持，已静音播放</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Bottom control bar */}
      <div className="vm-bottom-bar">
        <div className="vm-progress-wrap" onClick={handleSeekClick}>
          <div className="vm-progress-track">
            <div className="vm-progress-buffered" style={{ width: `${bufferedPct}%` }} />
            <div className="vm-progress-played" style={{ width: `${playedPct}%` }} />
          </div>
          <div className="vm-progress-thumb" style={{ left: `${playedPct}%` }} />
        </div>

        <div className="vm-controls-row">
          <div className="vm-controls-left">
            <button type="button" className="vm-icon-btn" onClick={togglePlay} title="播放/暂停">
              {telemetry.state === 'playing' ? <Pause size={16} /> : <Play size={16} />}
            </button>

            <div className="vm-volume-wrap">
              <button type="button" className="vm-icon-btn" onClick={toggleMute} title="静音">
                {muted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setVolume(v);
                  if (v > 0 && muted) {
                    setMuted(false);
                    engineRef.current?.setMuted(false);
                  }
                  engineRef.current?.setVolume(v);
                }}
                className="vm-volume-slider"
              />
            </div>

            <span className="vm-time">
              {formatTime(telemetry.currentTime)}
              <span className="vm-time-total"> / {formatTime(telemetry.duration)}</span>
            </span>
          </div>

          <div className="vm-controls-right">
            <button
              type="button"
              className={`vm-icon-btn ${settingsOpen ? 'active' : ''}`}
              onClick={() => setSettingsOpen((v) => !v)}
              title="设置与视频信息"
            >
              <Settings size={15} />
            </button>

            <button type="button" className="vm-icon-btn" onClick={toggleFullscreen} title="全屏">
              {isFullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
            </button>
          </div>
        </div>
      </div>
        </>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".mp4,.mov,.m4v,.mkv,.flv,.ts,.m3u8,.heic,.heif,video/*,image/*"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleFileLoad(f);
        }}
      />
    </div>
  );
};
