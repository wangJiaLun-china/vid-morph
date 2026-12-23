export interface ParsedHvcC {
  configurationVersion: number;
  generalProfileSpace: number;
  generalTierFlag: number;
  generalProfileIdc: number;
  generalLevelIdc: number;
  chromaFormat: number;
  bitDepthLuma: 8 | 10;
  bitDepthChroma: 8 | 10;
  nalLengthSize: 1 | 2 | 4;
  paramSets: Uint8Array[];
}

export interface ParsedHevcSps {
  profileSpace: number;
  tierFlag: number;
  profileIdc: number;
  profileCompatibilityFlags: number;
  constraintIndicatorFlags: Uint8Array;
  levelIdc: number;
  chromaFormatIdc: number;
  width: number;
  height: number;
  bitDepthLumaMinus8: number;
  bitDepthChromaMinus8: number;
  codec: string;
}

export interface HevcTrackConfigInput {
  codec: string;
  codedWidth: number;
  codedHeight: number;
}

const ANNEX_B_START_CODE = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
const PARAM_SET_NAL_TYPES = new Set([32, 33, 34]); // VPS, SPS, PPS

export function isHevcKeyframeNalu(nalType: number): boolean {
  // BLA_W_LP(16)..CRA_NUT(21)
  return nalType >= 16 && nalType <= 21;
}

/**
 * Parse an ISO/IEC 14496-15 HEVCDecoderConfigurationRecord (`hvcC` payload, without 8-byte box header).
 */
export function parseHvcC(bytes: Uint8Array): ParsedHvcC {
  if (bytes.byteLength < 23) {
    throw new Error(`Invalid hvcC length: ${bytes.byteLength}`);
  }
  const configurationVersion = bytes[0];
  const profileByte = bytes[1];
  const generalProfileSpace = (profileByte >> 6) & 0x03;
  const generalTierFlag = (profileByte >> 5) & 0x01;
  const generalProfileIdc = profileByte & 0x1f;
  const generalLevelIdc = bytes[12];
  const chromaFormat = bytes[16] & 0x03;
  const rawBitDepthLuma = (bytes[17] & 0x07) + 8;
  const rawBitDepthChroma = (bytes[18] & 0x07) + 8;
  const bitDepthLuma: 8 | 10 = rawBitDepthLuma > 8 ? 10 : 8;
  const bitDepthChroma: 8 | 10 = rawBitDepthChroma > 8 ? 10 : 8;

  const lengthSizeMinusOne = bytes[21] & 0x03;
  const nalLengthSize = (lengthSizeMinusOne + 1) as 1 | 2 | 3 | 4;
  if (nalLengthSize !== 1 && nalLengthSize !== 2 && nalLengthSize !== 4) {
    throw new Error(`Unsupported HEVC NAL length size: ${nalLengthSize}`);
  }

  const numOfArrays = bytes[22];
  let cursor = 23;
  const paramSets: Uint8Array[] = [];

  for (let i = 0; i < numOfArrays; i++) {
    if (cursor + 3 > bytes.byteLength) break;
    // bytes[cursor]: array_completeness (1b) + reserved (1b) + NAL_unit_type (6b)
    const numNalus = (bytes[cursor + 1] << 8) | bytes[cursor + 2];
    cursor += 3;

    for (let j = 0; j < numNalus; j++) {
      if (cursor + 2 > bytes.byteLength) break;
      const naluLength = (bytes[cursor] << 8) | bytes[cursor + 1];
      cursor += 2;
      if (cursor + naluLength > bytes.byteLength) break;
      if (naluLength > 0) {
        paramSets.push(bytes.slice(cursor, cursor + naluLength));
      }
      cursor += naluLength;
    }
  }

  return {
    configurationVersion,
    generalProfileSpace,
    generalTierFlag,
    generalProfileIdc,
    generalLevelIdc,
    chromaFormat,
    bitDepthLuma,
    bitDepthChroma,
    nalLengthSize,
    paramSets,
  };
}

function readNaluLength(data: Uint8Array, offset: number, nalLengthSize: number): number {
  if (nalLengthSize === 4) {
    return (
      ((data[offset] << 24) |
        (data[offset + 1] << 16) |
        (data[offset + 2] << 8) |
        data[offset + 3]) >>>
      0
    );
  }
  if (nalLengthSize === 2) {
    return ((data[offset] << 8) | data[offset + 1]) >>> 0;
  }
  return data[offset];
}

export function getHevcNalType(nalUnitFirstByte: number): number {
  return (nalUnitFirstByte >> 1) & 0x3f;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Deduplicate byte-identical VPS/SPS/PPS NALUs inside an `hvcC` configuration record
 * (fixes encoders/remuxers like WeChat that emit 2x duplicate parameter set arrays).
 */
export function sanitizeHvcC(hvcCBytes: Uint8Array): Uint8Array {
  if (hvcCBytes.byteLength < 23) return hvcCBytes;

  const numOfArrays = hvcCBytes[22];
  let cursor = 23;
  const arrays: Array<{ headerByte: number; nalus: Uint8Array[] }> = [];
  let hadDuplicate = false;

  for (let i = 0; i < numOfArrays; i++) {
    if (cursor + 3 > hvcCBytes.byteLength) return hvcCBytes;
    const headerByte = hvcCBytes[cursor];
    const numNalus = (hvcCBytes[cursor + 1] << 8) | hvcCBytes[cursor + 2];
    cursor += 3;

    const unique: Uint8Array[] = [];
    for (let j = 0; j < numNalus; j++) {
      if (cursor + 2 > hvcCBytes.byteLength) return hvcCBytes;
      const naluLength = (hvcCBytes[cursor] << 8) | hvcCBytes[cursor + 1];
      cursor += 2;
      if (cursor + naluLength > hvcCBytes.byteLength) return hvcCBytes;
      const nalu = hvcCBytes.subarray(cursor, cursor + naluLength);
      cursor += naluLength;
      if (naluLength === 0) continue;
      if (unique.some((existing) => bytesEqual(existing, nalu))) {
        hadDuplicate = true;
      } else {
        unique.push(nalu);
      }
    }
    if (unique.length > 0) {
      arrays.push({ headerByte, nalus: unique });
    }
  }

  if (!hadDuplicate) return hvcCBytes;

  let totalLen = 23;
  for (const arr of arrays) {
    totalLen += 3;
    for (const n of arr.nalus) totalLen += 2 + n.byteLength;
  }

  const out = new Uint8Array(totalLen);
  out.set(hvcCBytes.subarray(0, 22), 0);
  out[22] = arrays.length;
  let wp = 23;
  for (const arr of arrays) {
    out[wp++] = arr.headerByte;
    out[wp++] = (arr.nalus.length >>> 8) & 0xff;
    out[wp++] = arr.nalus.length & 0xff;
    for (const n of arr.nalus) {
      out[wp++] = (n.byteLength >>> 8) & 0xff;
      out[wp++] = n.byteLength & 0xff;
      out.set(n, wp);
      wp += n.byteLength;
    }
  }
  return out;
}

function writeNaluLength(out: Uint8Array, offset: number, len: number, nalLengthSize: number): void {
  if (nalLengthSize === 4) {
    out[offset] = (len >>> 24) & 0xff;
    out[offset + 1] = (len >>> 16) & 0xff;
    out[offset + 2] = (len >>> 8) & 0xff;
    out[offset + 3] = len & 0xff;
  } else if (nalLengthSize === 2) {
    out[offset] = (len >>> 8) & 0xff;
    out[offset + 1] = len & 0xff;
  } else {
    out[offset] = len & 0xff;
  }
}

/**
 * Strip in-band VPS (32), SPS (33), PPS (34), and AUD (35) NALUs from an HVCC sample
 * so strict `hvc1` decoders (e.g. macOS VideoToolbox via WebCodecs) receive VCL slice NALUs only.
 */
export function stripParamSetsFromHvccSample(
  sampleData: Uint8Array,
  nalLengthSize: number,
): Uint8Array {
  const kept: Uint8Array[] = [];
  let hadStripped = false;
  let offset = 0;

  while (offset + nalLengthSize <= sampleData.byteLength) {
    const naluLen = readNaluLength(sampleData, offset, nalLengthSize);
    offset += nalLengthSize;
    if (naluLen === 0 || offset + naluLen > sampleData.byteLength) break;
    const nalu = sampleData.subarray(offset, offset + naluLen);
    offset += naluLen;
    const nalType = getHevcNalType(nalu[0]);
    if (nalType === 32 || nalType === 33 || nalType === 34 || nalType === 35) {
      hadStripped = true;
    } else {
      kept.push(nalu);
    }
  }

  if (!hadStripped || kept.length === 0) {
    return sampleData;
  }

  let totalBytes = 0;
  for (const n of kept) totalBytes += nalLengthSize + n.byteLength;
  const out = new Uint8Array(totalBytes);
  let wp = 0;
  for (const n of kept) {
    writeNaluLength(out, wp, n.byteLength, nalLengthSize);
    wp += nalLengthSize;
    out.set(n, wp);
    wp += n.byteLength;
  }
  return out;
}

/**
 * Convert an MP4/MOV length-prefixed HEVC sample into Annex-B (`00 00 00 01` start-code delimited).
 * On keyframes (`prependParamSets = true`), injects VPS/SPS/PPS from `hvcC` unless already present in-band (`hev1`).
 */
export function convertHvccSampleToAnnexB(
  sampleData: Uint8Array,
  nalLengthSize: number,
  paramSets: Uint8Array[],
  prependParamSets: boolean,
): Uint8Array {
  const sampleNalus: Uint8Array[] = [];
  const presentParamTypes = new Set<number>();

  let offset = 0;
  while (offset + nalLengthSize <= sampleData.byteLength) {
    const naluLen = readNaluLength(sampleData, offset, nalLengthSize);
    offset += nalLengthSize;
    if (naluLen === 0 || offset + naluLen > sampleData.byteLength) {
      break;
    }
    const nalu = sampleData.subarray(offset, offset + naluLen);
    sampleNalus.push(nalu);
    const nalType = getHevcNalType(nalu[0]);
    if (PARAM_SET_NAL_TYPES.has(nalType)) {
      presentParamTypes.add(nalType);
    }
    offset += naluLen;
  }

  const prefixNalus: Uint8Array[] = [];
  if (prependParamSets && paramSets.length > 0) {
    for (const ps of paramSets) {
      if (ps.byteLength === 0) continue;
      const psType = getHevcNalType(ps[0]);
      if (!presentParamTypes.has(psType)) {
        prefixNalus.push(ps);
      }
    }
  }

  let totalBytes = 0;
  for (const n of prefixNalus) {
    totalBytes += 4 + n.byteLength;
  }
  for (const n of sampleNalus) {
    totalBytes += 4 + n.byteLength;
  }

  const out = new Uint8Array(totalBytes);
  let writePos = 0;

  for (const n of prefixNalus) {
    out.set(ANNEX_B_START_CODE, writePos);
    writePos += 4;
    out.set(n, writePos);
    writePos += n.byteLength;
  }
  for (const n of sampleNalus) {
    out.set(ANNEX_B_START_CODE, writePos);
    writePos += 4;
    out.set(n, writePos);
    writePos += n.byteLength;
  }

  return out;
}

/**
 * Build ordered WebCodecs VideoDecoderConfig candidates.
 * If the container uses `hev1.*`, appends `hvc1.*` equivalents with the same `hvcC` description
 * because many Chromium/macOS hardware decoders reject `hev1` tag strings despite identical hvcC data.
 */
export function buildWebCodecsConfigCandidates(
  track: HevcTrackConfigInput,
  hvcCBytes: Uint8Array,
): VideoDecoderConfig[] {
  const codecVariants = [track.codec];
  if (track.codec.startsWith('hev1.')) {
    codecVariants.push(`hvc1.${track.codec.slice(5)}`);
  }

  const candidates: VideoDecoderConfig[] = [];
  for (const codec of codecVariants) {
    candidates.push({
      codec,
      codedWidth: track.codedWidth,
      codedHeight: track.codedHeight,
      description: hvcCBytes,
      hardwareAcceleration: 'prefer-hardware',
    });
    candidates.push({
      codec,
      codedWidth: track.codedWidth,
      codedHeight: track.codedHeight,
      description: hvcCBytes,
      hardwareAcceleration: 'no-preference',
    });
  }
  return candidates;
}

/**
 * Split an Annex-B byte stream (3-byte or 4-byte start codes) into raw NAL units.
 */
export function splitAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  const len = data.byteLength;
  let i = 0;

  // Locate first start code
  let naluStart = -1;
  while (i + 2 < len) {
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) {
        naluStart = i + 3;
        i += 3;
        break;
      }
      if (i + 3 < len && data[i + 2] === 0 && data[i + 3] === 1) {
        naluStart = i + 4;
        i += 4;
        break;
      }
    }
    i++;
  }

  if (naluStart < 0) {
    return nalus;
  }

  while (i < len) {
    if (i + 2 < len && data[i] === 0 && data[i + 1] === 0) {
      let scLen = 0;
      if (data[i + 2] === 1) {
        scLen = 3;
      } else if (i + 3 < len && data[i + 2] === 0 && data[i + 3] === 1) {
        scLen = 4;
      }
      if (scLen > 0) {
        if (i > naluStart) {
          nalus.push(data.subarray(naluStart, i));
        }
        i += scLen;
        naluStart = i;
        continue;
      }
    }
    i++;
  }

  if (naluStart < len) {
    nalus.push(data.subarray(naluStart, len));
  }

  return nalus;
}

/**
 * Convert an array of raw NAL units into 4-byte length-prefixed HVCC sample bytes.
 * Skips Access Unit Delimiters (type 35).
 */
export function convertAnnexBToHvcc(nalus: Uint8Array[]): Uint8Array {
  const filtered: Uint8Array[] = [];
  let total = 0;
  for (const n of nalus) {
    if (n.byteLength === 0) continue;
    const nalType = getHevcNalType(n[0]);
    if (nalType === 35) continue; // AUD
    filtered.push(n);
    total += 4 + n.byteLength;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const n of filtered) {
    const l = n.byteLength;
    out[offset] = (l >>> 24) & 0xff;
    out[offset + 1] = (l >>> 16) & 0xff;
    out[offset + 2] = (l >>> 8) & 0xff;
    out[offset + 3] = l & 0xff;
    out.set(n, offset + 4);
    offset += 4 + l;
  }
  return out;
}

function stripEmulationPrevention(naluPayload: Uint8Array): Uint8Array {
  const out = new Uint8Array(naluPayload.byteLength);
  let j = 0;
  let zeros = 0;
  for (let i = 0; i < naluPayload.byteLength; i++) {
    const b = naluPayload[i];
    if (zeros === 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out[j++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, j);
}

class BitReader {
  private readonly data: Uint8Array;
  private bitPos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  readBit(): number {
    const byteIdx = this.bitPos >> 3;
    if (byteIdx >= this.data.byteLength) return 0;
    const bitIdx = 7 - (this.bitPos & 7);
    this.bitPos++;
    return (this.data[byteIdx] >> bitIdx) & 1;
  }

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i++) {
      val = val * 2 + this.readBit();
    }
    return val;
  }

  skipBits(n: number): void {
    this.bitPos += n;
  }

  readUE(): number {
    let leadingZeros = 0;
    while (this.bitPos < this.data.byteLength * 8 && this.readBit() === 0) {
      leadingZeros++;
      if (leadingZeros > 31) return 0;
    }
    if (leadingZeros === 0) return 0;
    const suffix = this.readBits(leadingZeros);
    return ((1 << leadingZeros) - 1) + suffix;
  }
}

function reverseBits32(v: number): number {
  let r = 0;
  for (let i = 0; i < 32; i++) {
    r = (r << 1) | ((v >>> i) & 1);
  }
  return r >>> 0;
}

export function formatHevcCodecString(
  profileSpace: number,
  tierFlag: number,
  profileIdc: number,
  profileCompatibilityFlags: number,
  constraintIndicatorFlags: Uint8Array,
  levelIdc: number,
): string {
  const spacePrefix = ['', 'A', 'B', 'C'][profileSpace] ?? '';
  const compatHex = reverseBits32(profileCompatibilityFlags).toString(16).toUpperCase();
  const tierChar = tierFlag ? 'H' : 'L';

  let lastNonZero = -1;
  for (let i = constraintIndicatorFlags.length - 1; i >= 0; i--) {
    if (constraintIndicatorFlags[i] !== 0) {
      lastNonZero = i;
      break;
    }
  }
  const constraints: string[] = [];
  for (let i = 0; i <= lastNonZero; i++) {
    constraints.push(constraintIndicatorFlags[i].toString(16).toUpperCase());
  }
  const constraintSuffix = constraints.length > 0 ? `.${constraints.join('.')}` : '.B0';

  return `hvc1.${spacePrefix}${profileIdc}.${compatHex}.${tierChar}${levelIdc}${constraintSuffix}`;
}

/**
 * Parse an HEVC SPS NAL unit (including the 2-byte NALU header) into dimensions, bit depth, and RFC 6381 codec string.
 */
export function parseHevcSps(spsNalu: Uint8Array): ParsedHevcSps {
  if (spsNalu.byteLength < 16) {
    throw new Error(`Invalid HEVC SPS NALU length: ${spsNalu.byteLength}`);
  }
  const rbsp = stripEmulationPrevention(spsNalu.subarray(2));
  const br = new BitReader(rbsp);

  br.skipBits(4); // sps_video_parameter_set_id
  const spsMaxSubLayersMinus1 = br.readBits(3);
  br.skipBits(1); // sps_temporal_id_nesting_flag

  // profile_tier_level(1, spsMaxSubLayersMinus1)
  const profileSpace = br.readBits(2);
  const tierFlag = br.readBit();
  const profileIdc = br.readBits(5);
  const profileCompatibilityFlags = br.readBits(32);

  const constraintIndicatorFlags = new Uint8Array(6);
  for (let i = 0; i < 6; i++) {
    constraintIndicatorFlags[i] = br.readBits(8);
  }
  const levelIdc = br.readBits(8);

  if (spsMaxSubLayersMinus1 > 0) {
    const subProfilePresent: number[] = [];
    const subLevelPresent: number[] = [];
    for (let i = 0; i < spsMaxSubLayersMinus1; i++) {
      subProfilePresent.push(br.readBit());
      subLevelPresent.push(br.readBit());
    }
    for (let i = spsMaxSubLayersMinus1; i < 8; i++) {
      br.skipBits(2); // reserved_zero_2bits
    }
    for (let i = 0; i < spsMaxSubLayersMinus1; i++) {
      if (subProfilePresent[i]) br.skipBits(88);
      if (subLevelPresent[i]) br.skipBits(8);
    }
  }

  br.readUE(); // sps_seq_parameter_set_id
  const chromaFormatIdc = br.readUE();
  if (chromaFormatIdc === 3) {
    br.skipBits(1); // separate_colour_plane_flag
  }

  let width = br.readUE();
  let height = br.readUE();
  const conformanceWindowFlag = br.readBit();
  if (conformanceWindowFlag) {
    const left = br.readUE();
    const right = br.readUE();
    const top = br.readUE();
    const bottom = br.readUE();
    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
    width -= (left + right) * subWidthC;
    height -= (top + bottom) * subHeightC;
  }

  const bitDepthLumaMinus8 = br.readUE();
  const bitDepthChromaMinus8 = br.readUE();

  const codec = formatHevcCodecString(
    profileSpace,
    tierFlag,
    profileIdc,
    profileCompatibilityFlags,
    constraintIndicatorFlags,
    levelIdc,
  );

  return {
    profileSpace,
    tierFlag,
    profileIdc,
    profileCompatibilityFlags,
    constraintIndicatorFlags,
    levelIdc,
    chromaFormatIdc,
    width: Math.max(0, width),
    height: Math.max(0, height),
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    codec,
  };
}

/**
 * Construct an ISO/IEC 14496-15 `hvcC` configuration record from raw VPS/SPS/PPS NALUs.
 */
export function buildHvcCFromParamSets(
  vpsList: Uint8Array[],
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
): {
  hvcCBytes: Uint8Array;
  codec: string;
  width: number;
  height: number;
  bitDepth: 8 | 10;
} {
  if (spsList.length === 0) {
    throw new Error('Cannot build hvcC without at least one HEVC SPS NALU');
  }
  const sps = parseHevcSps(spsList[0]);

  const arrays: Array<{ nalType: number; nalus: Uint8Array[] }> = [];
  if (vpsList.length > 0) arrays.push({ nalType: 32, nalus: vpsList });
  if (spsList.length > 0) arrays.push({ nalType: 33, nalus: spsList });
  if (ppsList.length > 0) arrays.push({ nalType: 34, nalus: ppsList });

  let payloadLen = 23;
  for (const arr of arrays) {
    payloadLen += 3;
    for (const n of arr.nalus) {
      payloadLen += 2 + n.byteLength;
    }
  }

  const hvcCBytes = new Uint8Array(payloadLen);
  hvcCBytes[0] = 1; // configurationVersion
  hvcCBytes[1] =
    ((sps.profileSpace & 0x03) << 6) |
    ((sps.tierFlag & 0x01) << 5) |
    (sps.profileIdc & 0x1f);

  const compat = sps.profileCompatibilityFlags >>> 0;
  hvcCBytes[2] = (compat >>> 24) & 0xff;
  hvcCBytes[3] = (compat >>> 16) & 0xff;
  hvcCBytes[4] = (compat >>> 8) & 0xff;
  hvcCBytes[5] = compat & 0xff;

  hvcCBytes.set(sps.constraintIndicatorFlags.subarray(0, 6), 6);
  hvcCBytes[12] = sps.levelIdc & 0xff;
  hvcCBytes[13] = 0xf0;
  hvcCBytes[14] = 0x00;
  hvcCBytes[15] = 0xfc;
  hvcCBytes[16] = 0xfc | (sps.chromaFormatIdc & 0x03);
  hvcCBytes[17] = 0xf8 | (sps.bitDepthLumaMinus8 & 0x07);
  hvcCBytes[18] = 0xf8 | (sps.bitDepthChromaMinus8 & 0x07);
  hvcCBytes[19] = 0x00;
  hvcCBytes[20] = 0x00;
  hvcCBytes[21] = 0x0f; // lengthSizeMinusOne = 3 -> 4-byte NALU lengths
  hvcCBytes[22] = arrays.length;

  let cursor = 23;
  for (const arr of arrays) {
    hvcCBytes[cursor++] = 0x80 | (arr.nalType & 0x3f);
    hvcCBytes[cursor++] = (arr.nalus.length >>> 8) & 0xff;
    hvcCBytes[cursor++] = arr.nalus.length & 0xff;
    for (const n of arr.nalus) {
      hvcCBytes[cursor++] = (n.byteLength >>> 8) & 0xff;
      hvcCBytes[cursor++] = n.byteLength & 0xff;
      hvcCBytes.set(n, cursor);
      cursor += n.byteLength;
    }
  }

  return {
    hvcCBytes,
    codec: sps.codec,
    width: sps.width,
    height: sps.height,
    bitDepth: sps.bitDepthLumaMinus8 > 0 ? 10 : 8,
  };
}
