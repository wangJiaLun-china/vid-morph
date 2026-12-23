import type { ActiveDecoderKind } from '../../shared/types';
import type { ParsedHvcC } from '../demuxer/hevc-nal-converter';

export interface DemuxedVideoSample {
  data: Uint8Array;
  isKeyframe: boolean;
  ptsUs: number;
  dtsUs: number;
  durationUs: number;
}

export interface HevcVideoTrackMeta {
  id: number;
  codec: string;
  codecTag: 'hvc1' | 'hev1';
  width: number;
  height: number;
  rotation?: 0 | 90 | 180 | 270;
  timescale: number;
  durationSec: number;
  fps: number;
  hvcCBytes: Uint8Array;
  parsedHvcC: ParsedHvcC;
}

export interface AudioTrackMeta {
  id: number;
  codec: string;
  sampleRate: number;
  channelCount: number;
  timescale: number;
  durationSec: number;
  description?: Uint8Array;
}

export interface DemuxedAudioSample {
  data: Uint8Array;
  isKeyframe: boolean;
  ptsUs: number;
  durationUs: number;
}

export type DecodedVideoFrame =
  | {
      kind: 'webcodecs';
      frame: VideoFrame;
      ptsUs: number;
      durationUs: number;
      close(): void;
    }
  | {
      kind: 'yuv';
      y: Uint8Array | Uint16Array;
      cb: Uint8Array | Uint16Array;
      cr: Uint8Array | Uint16Array;
      width: number;
      height: number;
      chromaWidth: number;
      chromaHeight: number;
      bitDepth: 8 | 10;
      ptsUs: number;
      durationUs: number;
      close(): void;
    };

export interface HevcDecoderCallbacks {
  onFrame: (frame: DecodedVideoFrame) => void;
  onError: (err: Error) => void;
}

export interface HevcVideoDecoderAdapter {
  readonly activeKind: ActiveDecoderKind;
  init(track: HevcVideoTrackMeta, callbacks: HevcDecoderCallbacks): Promise<void>;
  decode(sample: DemuxedVideoSample): void;
  flush(): Promise<void>;
  reset(): Promise<void>;
  getQueueSize(): number;
  close(): void;
}
