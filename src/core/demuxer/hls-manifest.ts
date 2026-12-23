export interface HlsVariant {
  uri: string;
  bandwidth: number;
  codecs?: string;
  resolution?: string;
}

export interface HlsByteRange {
  length: number;
  offset: number;
}

export interface HlsSegment {
  uri: string;
  durationSec: number;
  startTimeSec: number;
  sequence: number;
  initSegmentUri?: string;
  initByteRange?: HlsByteRange;
  byteRange?: HlsByteRange;
}

export type ParsedHlsPlaylist =
  | {
      type: 'master';
      variants: HlsVariant[];
    }
  | {
      type: 'media';
      targetDuration: number;
      mediaSequence: number;
      isLive: boolean;
      totalDurationSec: number;
      hasInitMap: boolean;
      segments: HlsSegment[];
    };

function parseAttrMap(attrText: string): Map<string, string> {
  const map = new Map<string, string>();
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(attrText)) !== null) {
    const key = match[1].toUpperCase();
    const val = match[3] !== undefined ? match[3] : match[4];
    map.set(key, val);
  }
  return map;
}

function parseByteRange(raw: string, prevEnd: number): HlsByteRange | undefined {
  const parts = raw.split('@');
  const length = Number(parts[0]);
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const offset = parts[1] !== undefined ? Number(parts[1]) : prevEnd;
  if (!Number.isFinite(offset) || offset < 0) return undefined;
  return { length, offset };
}

function resolveUri(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

export function parseHlsManifest(text: string, baseUrl: string): ParsedHlsPlaylist {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const variants: HlsVariant[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const attrs = parseAttrMap(line.slice('#EXT-X-STREAM-INF:'.length));
      // Find next non-comment URI line
      let uriLine = '';
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          uriLine = lines[j];
          i = j;
          break;
        }
      }
      if (!uriLine) continue;
      variants.push({
        uri: resolveUri(uriLine, baseUrl),
        bandwidth: Number(attrs.get('BANDWIDTH')) || 0,
        codecs: attrs.get('CODECS'),
        resolution: attrs.get('RESOLUTION'),
      });
    }
    return { type: 'master', variants };
  }

  let targetDuration = 6;
  let mediaSequence = 0;
  let isLive = true;
  let hasInitMap = false;

  let currentInitUri: string | undefined;
  let currentInitRange: HlsByteRange | undefined;
  let pendingDuration: number | null = null;
  let pendingRange: HlsByteRange | undefined;
  let lastRangeEnd = 0;
  let lastInitRangeEnd = 0;
  let cumulativeTime = 0;

  const segments: HlsSegment[] = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || 6;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
    } else if (line === '#EXT-X-ENDLIST') {
      isLive = false;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      hasInitMap = true;
      const attrs = parseAttrMap(line.slice('#EXT-X-MAP:'.length));
      const rawUri = attrs.get('URI');
      if (rawUri) {
        currentInitUri = resolveUri(rawUri, baseUrl);
      }
      const rawRange = attrs.get('BYTERANGE');
      if (rawRange) {
        currentInitRange = parseByteRange(rawRange, lastInitRangeEnd);
        if (currentInitRange) {
          lastInitRangeEnd = currentInitRange.offset + currentInitRange.length;
        }
      } else {
        currentInitRange = undefined;
      }
    } else if (line.startsWith('#EXTINF:')) {
      const durPart = line.slice('#EXTINF:'.length).split(',')[0];
      pendingDuration = Number(durPart) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const range = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastRangeEnd);
      if (range) {
        pendingRange = range;
        lastRangeEnd = range.offset + range.length;
      }
    } else if (!line.startsWith('#')) {
      const durationSec = pendingDuration ?? targetDuration;
      segments.push({
        uri: resolveUri(line, baseUrl),
        durationSec,
        startTimeSec: cumulativeTime,
        sequence: mediaSequence + segments.length,
        initSegmentUri: currentInitUri,
        initByteRange: currentInitRange,
        byteRange: pendingRange,
      });
      cumulativeTime += durationSec;
      pendingDuration = null;
      pendingRange = undefined;
    }
  }

  return {
    type: 'media',
    targetDuration,
    mediaSequence,
    isLive,
    totalDurationSec: cumulativeTime,
    hasInitMap,
    segments,
  };
}

export function pickPreferredVariant(variants: HlsVariant[]): HlsVariant | null {
  if (variants.length === 0) return null;
  const hevcVariants = variants.filter((v) => {
    const c = (v.codecs ?? '').toLowerCase();
    return c.includes('hvc1') || c.includes('hev1');
  });
  const pool = hevcVariants.length > 0 ? hevcVariants : variants;
  return [...pool].sort((a, b) => b.bandwidth - a.bandwidth)[0];
}
