import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Download,
  Maximize2,
  RotateCw,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  canvasToEncodedBlob,
  decodeHeicToCanvas,
  type DecodedHeicCanvasResult,
} from '../core/heic/heic-decoder';
import type { DecoderPreference } from '../shared/types';

export interface HeicViewerProps {
  file?: File;
  url?: string;
  fileName?: string;
  decoderPreference: DecoderPreference;
  onDecoderChange: (pref: DecoderPreference) => void;
  onOpenFile: () => void;
}

function deriveBaseName(file?: File, url?: string, fileName?: string): string {
  const raw = file?.name || fileName || url?.split(/[?#]/)[0].split('/').pop() || 'image';
  return raw.replace(/\.(heic|heif|jpe?g|png|webp)$/i, '') || 'image';
}

function createRotatedCanvas(
  source: HTMLCanvasElement | OffscreenCanvas,
  angleDeg: number,
): HTMLCanvasElement {
  const norm = ((angleDeg % 360) + 360) % 360;
  const swap = norm === 90 || norm === 270;
  const out = document.createElement('canvas');
  out.width = swap ? source.height : source.width;
  out.height = swap ? source.width : source.height;
  const ctx = out.getContext('2d')!;
  if (norm !== 0) {
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((norm * Math.PI) / 180);
    ctx.drawImage(source, -source.width / 2, -source.height / 2);
  } else {
    ctx.drawImage(source, 0, 0);
  }
  return out;
}

export const HeicViewer: React.FC<HeicViewerProps> = ({
  file,
  url,
  fileName,
  decoderPreference,
  onDecoderChange,
  onOpenFile,
}) => {
  const stageRef = useRef<HTMLDivElement>(null);
  const decodedCanvasRef = useRef<HTMLCanvasElement | OffscreenCanvas | null>(null);
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ active: false, startX: 0, startY: 0, originX: 0, originY: 0 });

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [meta, setMeta] = useState<Omit<DecodedHeicCanvasResult, 'canvas'> | null>(null);
  const [fitScale, setFitScale] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState(true);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [rotationDeg, setRotationDeg] = useState(0);
  const [exporting, setExporting] = useState(false);

  const computeFitScale = useCallback((imgW: number, imgH: number, rotDeg: number): number => {
    const el = stageRef.current;
    if (!el || imgW <= 0 || imgH <= 0) return 1;
    const norm = ((rotDeg % 360) + 360) % 360;
    const effW = norm === 90 || norm === 270 ? imgH : imgW;
    const effH = norm === 90 || norm === 270 ? imgW : imgH;
    const rect = el.getBoundingClientRect();
    const availW = Math.max(120, rect.width - 32);
    const availH = Math.max(120, rect.height - 96);
    return Math.min(1, availW / effW, availH / effH);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;

    const run = async () => {
      setLoading(true);
      setError(null);
      setPreviewUrl(null);
      setMeta(null);
      setRotationDeg(0);
      setPan({ x: 0, y: 0 });
      setFitMode(true);
      decodedCanvasRef.current = null;

      try {
        let bytes: Uint8Array;
        if (file) {
          bytes = new Uint8Array(await file.arrayBuffer());
        } else if (url) {
          const resp = await fetch(url, { credentials: 'include' });
          if (!resp.ok) {
            throw new Error(`加载图片失败 (HTTP ${resp.status})`);
          }
          bytes = new Uint8Array(await resp.arrayBuffer());
        } else {
          throw new Error('未提供有效的 HEIC 图片源');
        }

        const decoded = await decodeHeicToCanvas(bytes, { decoderPreference });
        if (cancelled) return;

        decodedCanvasRef.current = decoded.canvas;
        const encoded = await canvasToEncodedBlob(decoded.canvas, 'image/webp', 0.94);
        if (cancelled) return;

        objectUrl = URL.createObjectURL(encoded.blob);
        setPreviewUrl(objectUrl);
        setMeta({
          width: decoded.width,
          height: decoded.height,
          bitDepth: decoded.bitDepth,
          tileCount: decoded.tileCount,
          decoderKind: decoded.decoderKind,
          decodeMs: decoded.decodeMs,
          isGrid: decoded.isGrid,
        });
        const initialScale = computeFitScale(decoded.width, decoded.height, 0);
        setFitScale(initialScale);
        setZoom(initialScale);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [computeFitScale, decoderPreference, file, url]);

  useEffect(() => {
    if (!meta) return;
    const onResize = () => {
      const nextFit = computeFitScale(meta.width, meta.height, rotationDeg);
      setFitScale(nextFit);
      if (fitMode) {
        setZoom(nextFit);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [computeFitScale, fitMode, meta, rotationDeg]);

  const handleToggleFit = () => {
    if (!meta) return;
    if (fitMode) {
      setFitMode(false);
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else {
      const nextFit = computeFitScale(meta.width, meta.height, rotationDeg);
      setFitScale(nextFit);
      setFitMode(true);
      setZoom(nextFit);
      setPan({ x: 0, y: 0 });
    }
  };

  const handleRotate = () => {
    if (!meta) return;
    const nextRot = (rotationDeg + 90) % 360;
    setRotationDeg(nextRot);
    if (fitMode) {
      const nextFit = computeFitScale(meta.width, meta.height, nextRot);
      setFitScale(nextFit);
      setZoom(nextFit);
      setPan({ x: 0, y: 0 });
    }
  };

  const adjustZoom = (factor: number) => {
    setFitMode(false);
    setZoom((prev) => Math.max(0.05, Math.min(8, Number((prev * factor).toFixed(3)))));
  };

  const handleExport = async (format: 'png' | 'jpeg') => {
    const srcCanvas = decodedCanvasRef.current;
    if (!srcCanvas || exporting) return;
    setExporting(true);
    try {
      const exportCanvas = createRotatedCanvas(srcCanvas, rotationDeg);
      const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
      const { blob } = await canvasToEncodedBlob(exportCanvas, mimeType, 0.94);
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = `${deriveBaseName(file, url, fileName)}.${format === 'png' ? 'png' : 'jpg'}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 1000);
    } finally {
      setExporting(false);
    }
  };

  const isWasm = meta?.decoderKind === 'wasm';

  return (
    <div
      ref={stageRef}
      className="vm-heic-stage"
      onWheel={(e) => {
        if (!meta) return;
        e.preventDefault();
        adjustZoom(e.deltaY < 0 ? 1.12 : 0.89);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
        dragStateRef.current = {
          active: true,
          startX: e.clientX,
          startY: e.clientY,
          originX: pan.x,
          originY: pan.y,
        };
      }}
      onPointerMove={(e) => {
        if (!dragStateRef.current.active) return;
        setPan({
          x: dragStateRef.current.originX + (e.clientX - dragStateRef.current.startX),
          y: dragStateRef.current.originY + (e.clientY - dragStateRef.current.startY),
        });
      }}
      onPointerUp={() => {
        dragStateRef.current.active = false;
      }}
      onPointerCancel={() => {
        dragStateRef.current.active = false;
      }}
    >
      <div className="vm-top-bar" style={{ opacity: 1, pointerEvents: 'auto' }}>
        <div className="vm-status-pill">
          <span className={`vm-dot ${meta ? (isWasm ? 'wasm' : 'hw') : ''}`} />
          <span>HEIC</span>
          {meta && (
            <span style={{ color: '#a1a1aa' }}>
              · {isWasm ? 'WASM' : 'HW'} · {meta.width}×{meta.height}
              {meta.tileCount > 1 ? ` · ${meta.tileCount}瓦片` : ''} · {meta.decodeMs}ms
            </span>
          )}
        </div>

        <button type="button" className="vm-btn-ghost" onClick={onOpenFile}>
          <Upload size={11} />
          打开文件
        </button>
      </div>

      {loading && (
        <div className="vm-center-overlay">
          <div className="vm-spinner" />
        </div>
      )}

      {error && (
        <div className="vm-center-overlay">
          <div className="vm-center-card">
            <strong style={{ fontSize: 13, color: '#fca5a5' }}>HEIC 解码失败</strong>
            <p style={{ fontSize: 11, color: '#a1a1aa', wordBreak: 'break-word' }}>{error}</p>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
              <button
                type="button"
                className="vm-primary-btn"
                onClick={() => onDecoderChange('wasm')}
              >
                切换 WASM 软解
              </button>
              <button type="button" className="vm-btn-ghost" onClick={onOpenFile}>
                打开其他文件
              </button>
            </div>
          </div>
        </div>
      )}

      {previewUrl && meta && (
        <img
          src={previewUrl}
          alt={deriveBaseName(file, url, fileName)}
          draggable={false}
          className="vm-heic-image"
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotationDeg}deg)`,
          }}
        />
      )}

      {meta && (
        <div
          className="vm-heic-toolbar"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="vm-icon-btn"
            onClick={() => adjustZoom(0.85)}
            title="缩小"
          >
            <ZoomOut size={15} />
          </button>
          <span className="vm-heic-zoom-label">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="vm-icon-btn"
            onClick={() => adjustZoom(1.18)}
            title="放大"
          >
            <ZoomIn size={15} />
          </button>
          <button
            type="button"
            className={`vm-btn-ghost ${fitMode ? '' : 'active'}`}
            onClick={handleToggleFit}
            title={fitMode ? '查看 1:1 原图' : '适应窗口'}
          >
            <Maximize2 size={11} />
            {fitMode ? `1:1` : `适应(${Math.round(fitScale * 100)}%)`}
          </button>
          <button
            type="button"
            className="vm-icon-btn"
            onClick={handleRotate}
            title="顺时针旋转 90°"
          >
            <RotateCw size={14} />
          </button>
          <div className="vm-heic-divider" />
          <button
            type="button"
            className="vm-btn-ghost"
            disabled={exporting}
            onClick={() => void handleExport('png')}
          >
            <Download size={11} />
            导出 PNG
          </button>
          <button
            type="button"
            className="vm-btn-ghost"
            disabled={exporting}
            onClick={() => void handleExport('jpeg')}
          >
            <Download size={11} />
            导出 JPG
          </button>
        </div>
      )}
    </div>
  );
};
