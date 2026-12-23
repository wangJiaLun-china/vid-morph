import type { AudioTrackMeta, DemuxedAudioSample } from '../decoders/types';

interface ScheduledAudioEntry {
  src: AudioBufferSourceNode;
  buffer: AudioBuffer;
  mediaPtsSec: number;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private decoder: AudioDecoder | null = null;
  private track: AudioTrackMeta | null = null;
  private config: AudioDecoderConfig | null = null;
  private scheduledEntries = new Set<ScheduledAudioEntry>();

  private audioSupported = false;
  private playing = false;
  private volume = 1;
  private muted = false;
  private playbackRate = 1;

  // Media time tracking: mediaTime = mediaAnchorSec + (ctx.currentTime - ctxAnchorSec) * playbackRate
  private mediaAnchorSec = 0;
  private ctxAnchorSec = 0;
  private nextScheduleCtxTime = 0;
  private lastScheduledMediaEndSec = 0;
  private closed = false;

  get isSupported(): boolean {
    return this.audioSupported;
  }

  isClockRunning(): boolean {
    return Boolean(
      this.ctx && this.ctx.state === 'running' && this.audioSupported && this.playing,
    );
  }

  async init(track: AudioTrackMeta | null): Promise<boolean> {
    this.reset();
    this.track = track;
    if (
      !track ||
      typeof AudioDecoder === 'undefined' ||
      typeof AudioContext === 'undefined'
    ) {
      return false;
    }

    const candidates: AudioDecoderConfig[] = [
      {
        codec: track.codec,
        sampleRate: track.sampleRate,
        numberOfChannels: track.channelCount,
        ...(track.description ? { description: track.description } : {}),
      },
    ];

    if (track.codec.startsWith('mp4a.40')) {
      candidates.push({
        codec: 'mp4a.40.2',
        sampleRate: track.sampleRate,
        numberOfChannels: track.channelCount,
        ...(track.description ? { description: track.description } : {}),
      });
    }

    let chosen: AudioDecoderConfig | null = null;
    for (const cfg of candidates) {
      try {
        const support = await AudioDecoder.isConfigSupported(cfg);
        if (support.supported && support.config) {
          chosen = support.config;
          break;
        }
      } catch {
        // Try next
      }
    }

    if (!chosen) {
      return false;
    }

    this.config = chosen;
    try {
      this.ctx = new AudioContext({ sampleRate: track.sampleRate });
    } catch {
      this.ctx = new AudioContext();
    }
    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = this.muted ? 0 : this.volume;
    this.gainNode.connect(this.ctx.destination);
    if (!this.playing && this.ctx.state === 'running') {
      await this.ctx.suspend().catch(() => {});
    }

    this.createAudioDecoder();
    this.audioSupported = true;
    return true;
  }

  private createAudioDecoder(): void {
    if (!this.config) return;
    this.decoder = new AudioDecoder({
      output: (audioData: AudioData) => {
        try {
          if (!this.closed) {
            this.scheduleAudioData(audioData);
          }
        } finally {
          audioData.close();
        }
      },
      error: () => {
        // Non-fatal: fall back to video-only clock if audio fails
        this.audioSupported = false;
      },
    });
    this.decoder.configure(this.config);
  }

  private scheduleAudioData(audioData: AudioData): void {
    if (!this.ctx || !this.gainNode || !this.track) return;
    const frames = audioData.numberOfFrames;
    const channels = audioData.numberOfChannels;
    if (frames === 0 || channels === 0) return;

    const audioBuffer = this.ctx.createBuffer(channels, frames, audioData.sampleRate);
    for (let ch = 0; ch < channels; ch++) {
      const channelData = audioBuffer.getChannelData(ch);
      audioData.copyTo(channelData, {
        planeIndex: ch,
        format: 'f32-planar',
      });
    }

    const mediaPtsSec = audioData.timestamp / 1_000_000;
    if (mediaPtsSec + audioBuffer.duration < this.getCurrentTimeSec() - 0.15) {
      // Too old after seek
      return;
    }

    this.scheduleBuffer(audioBuffer, mediaPtsSec, 0);
  }

  private scheduleBuffer(
    audioBuffer: AudioBuffer,
    mediaPtsSec: number,
    offsetSec = 0,
  ): void {
    if (!this.ctx || !this.gainNode) return;
    if (offsetSec >= audioBuffer.duration) return;

    const targetCtxTime =
      this.ctxAnchorSec + (mediaPtsSec + offsetSec - this.mediaAnchorSec) / this.playbackRate;

    const now = this.ctx.currentTime;
    const startAt = Math.max(now + 0.01, targetCtxTime, this.nextScheduleCtxTime);
    const remainingDuration = audioBuffer.duration - offsetSec;
    const scaledDuration = remainingDuration / this.playbackRate;

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.playbackRate.value = this.playbackRate;
    src.connect(this.gainNode);
    const entry: ScheduledAudioEntry = { src, buffer: audioBuffer, mediaPtsSec };
    this.scheduledEntries.add(entry);
    src.onended = () => {
      this.scheduledEntries.delete(entry);
    };
    if (offsetSec > 0) {
      src.start(startAt, offsetSec);
    } else {
      src.start(startAt);
    }

    this.nextScheduleCtxTime = startAt + scaledDuration;
    this.lastScheduledMediaEndSec = Math.max(
      this.lastScheduledMediaEndSec,
      mediaPtsSec + audioBuffer.duration,
    );
  }

  feedSamples(samples: DemuxedAudioSample[]): void {
    if (!this.audioSupported || !this.decoder || this.decoder.state !== 'configured') {
      return;
    }
    for (const s of samples) {
      const chunk = new EncodedAudioChunk({
        type: s.isKeyframe ? 'key' : 'delta',
        timestamp: s.ptsUs,
        duration: s.durationUs,
        data: s.data,
      });
      this.decoder.decode(chunk);
    }
  }

  async play(currentTimeSec: number): Promise<void> {
    this.playing = true;
    if (!this.ctx || !this.audioSupported) return;
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }
    this.mediaAnchorSec = currentTimeSec;
    this.ctxAnchorSec = this.ctx.currentTime;
    this.nextScheduleCtxTime = Math.max(this.nextScheduleCtxTime, this.ctx.currentTime + 0.01);
  }

  async pause(): Promise<void> {
    const current = this.getCurrentTimeSec();
    this.playing = false;
    this.mediaAnchorSec = current;
    if (this.ctx && this.ctx.state === 'running') {
      await this.ctx.suspend().catch(() => {});
    }
  }

  seek(timeSec: number): void {
    this.clearScheduledNodes();
    this.mediaAnchorSec = timeSec;
    this.ctxAnchorSec = this.ctx?.currentTime ?? 0;
    this.nextScheduleCtxTime = this.ctxAnchorSec + 0.02;
    this.lastScheduledMediaEndSec = timeSec;
    if (this.decoder && this.config) {
      if (this.decoder.state === 'configured') {
        this.decoder.reset();
        this.decoder.configure(this.config);
      } else if (this.decoder.state === 'closed') {
        this.createAudioDecoder();
      }
    }
  }

  private clearScheduledNodes(): void {
    for (const entry of this.scheduledEntries) {
      try {
        entry.src.stop();
      } catch {
        // Ignore already stopped
      }
      entry.src.disconnect();
    }
    this.scheduledEntries.clear();
  }

  getCurrentTimeSec(): number {
    if (!this.ctx || !this.audioSupported) {
      return this.mediaAnchorSec;
    }
    if (!this.playing) {
      return this.mediaAnchorSec;
    }
    return this.mediaAnchorSec + (this.ctx.currentTime - this.ctxAnchorSec) * this.playbackRate;
  }

  getBufferedAheadSec(): number {
    return Math.max(0, this.lastScheduledMediaEndSec - this.getCurrentTimeSec());
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.25, Math.min(4, rate));
    const current = this.ctx ? this.getCurrentTimeSec() : this.mediaAnchorSec;
    if (this.ctx) {
      this.mediaAnchorSec = current;
      this.ctxAnchorSec = this.ctx.currentTime;
    }
    this.playbackRate = clamped;

    const pending = Array.from(this.scheduledEntries)
      .filter((entry) => entry.mediaPtsSec + entry.buffer.duration > current + 0.005)
      .sort((a, b) => a.mediaPtsSec - b.mediaPtsSec);

    this.clearScheduledNodes();
    this.nextScheduleCtxTime = (this.ctx?.currentTime ?? 0) + 0.01;
    this.lastScheduledMediaEndSec = current;

    for (const entry of pending) {
      const offsetSec = Math.max(0, current - entry.mediaPtsSec);
      this.scheduleBuffer(entry.buffer, entry.mediaPtsSec, offsetSec);
    }
  }

  reset(): void {
    this.closed = false;
    this.playing = false;
    this.audioSupported = false;
    this.track = null;
    this.config = null;
    this.mediaAnchorSec = 0;
    this.ctxAnchorSec = 0;
    this.nextScheduleCtxTime = 0;
    this.lastScheduledMediaEndSec = 0;
    this.clearScheduledNodes();
    if (this.decoder && this.decoder.state !== 'closed') {
      try {
        this.decoder.close();
      } catch {
        // Ignore close error
      }
    }
    this.decoder = null;
    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch {
        // Ignore disconnect error
      }
      this.gainNode = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  close(): void {
    this.reset();
    this.closed = true;
  }
}
