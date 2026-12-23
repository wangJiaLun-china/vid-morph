import type { MediaContainerFormat } from '../../shared/types';
import type {
  AudioTrackMeta,
  DemuxedAudioSample,
  DemuxedVideoSample,
  HevcVideoTrackMeta,
} from '../decoders/types';

export interface DemuxerReadyInfo {
  container: MediaContainerFormat;
  videoTrack: HevcVideoTrackMeta;
  audioTrack: AudioTrackMeta | null;
  durationSec: number;
  isLive?: boolean;
}

export interface DemuxerCallbacks {
  onReady: (info: DemuxerReadyInfo) => void;
  onVideoSamples: (samples: DemuxedVideoSample[]) => void;
  onAudioSamples: (samples: DemuxedAudioSample[]) => void;
  onError: (err: Error) => void;
}

export interface HevcDemuxer {
  appendBuffer(chunk: Uint8Array, fileStart: number): number | undefined;
  flush(): void;
  seek(timeSec: number): { offset: number; time: number } | null;
  destroy(): void;
}
