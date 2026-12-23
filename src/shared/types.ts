export type DecoderPreference = 'auto' | 'webcodecs' | 'wasm';
export type ActiveDecoderKind = 'webcodecs-hw' | 'webcodecs-sw' | 'wasm';
export type TakeoverMode = 'on-failure' | 'always-hevc';
export type MediaContainerFormat = 'mp4' | 'mkv' | 'flv' | 'ts' | 'hls';

export interface ExtensionSettings {
  enabled: boolean;
  heicEnabled: boolean;
  decoderPreference: DecoderPreference;
  takeoverMode: TakeoverMode;
  disabledHosts: string[];
}

export interface HeicDecodeResponse {
  ok: boolean;
  notHeic?: boolean;
  dataUrl?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  bitDepth?: 8 | 10;
  tileCount?: number;
  decoderKind?: ActiveDecoderKind;
  decodeMs?: number;
  error?: string;
}

export interface ProbeResult {
  isMp4OrMov: boolean;
  isHevc: boolean;
  container?: MediaContainerFormat;
  codecTag?: 'hvc1' | 'hev1';
  needsTailRange?: boolean;
  moovOffset?: number;
  needsSegmentProbe?: boolean;
  firstSegmentUri?: string;
  reason?: string;
}

export interface PageVideoSummary {
  id: string;
  frameId?: number;
  src: string;
  width: number;
  height: number;
  videoWidth: number;
  videoHeight: number;
  takenOver: boolean;
  isHevcDetected: boolean;
  errorCode: number | null;
}

export interface TabVideosResponse {
  videos: PageVideoSummary[];
  status: 'ok' | 'restricted' | 'file_no_access' | 'error';
  message?: string;
}

export type RuntimeMessage =
  | { type: 'PROBE_VIDEO_URL'; url: string }
  | { type: 'UPDATE_TAB_BADGE'; count: number }
  | { type: 'REPORT_FRAME_VIDEOS'; videos: PageVideoSummary[] }
  | { type: 'GET_TAB_VIDEOS'; tabId: number; tabUrl?: string }
  | { type: 'GET_PAGE_VIDEOS' }
  | { type: 'TAKEOVER_VIDEO'; videoId: string; frameId?: number; tabId?: number }
  | { type: 'RESTORE_VIDEO'; videoId: string; frameId?: number; tabId?: number }
  | { type: 'SETTINGS_UPDATED'; settings: ExtensionSettings }
  | { type: 'OPEN_STANDALONE_PLAYER'; url?: string }
  | { type: 'DECODE_HEIC_URL'; url: string }
  | { type: 'OFFSCREEN_PING' }
  | { type: 'OFFSCREEN_DECODE_HEIC'; url: string; decoderPreference: DecoderPreference };

export interface InitialVideoState {
  videoId: string;
  src: string;
  isBlobUrl: boolean;
  autoplay: boolean;
  muted: boolean;
  loop: boolean;
  poster?: string;
  currentTime: number;
  volume: number;
  playbackRate: number;
  decoderPreference: DecoderPreference;
}

export type OverlayMessage =
  | { type: 'IFRAME_READY'; nonce: string }
  | { type: 'INIT_PLAYER'; nonce: string; payload: InitialVideoState }
  | { type: 'SETTINGS_CHANGE'; nonce: string; settings: ExtensionSettings }
  | { type: 'RESTORE_NATIVE'; nonce: string }
  | {
      type: 'PLAYER_TELEMETRY';
      nonce: string;
      status: 'loading' | 'playing' | 'paused' | 'error';
      activeDecoder?: ActiveDecoderKind;
      error?: string;
    };

export type BlobPortRequest =
  | { type: 'OPEN'; id: number }
  | { type: 'READ_RANGE'; id: number; start: number; end: number };

export type BlobPortResponse =
  | { type: 'OPEN_OK'; id: number; size: number }
  | { type: 'READ_OK'; id: number; buffer: ArrayBuffer; totalSize: number }
  | { type: 'ERROR'; id: number; message: string };
