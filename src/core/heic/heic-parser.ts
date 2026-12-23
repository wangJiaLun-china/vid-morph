import {
  parseHevcSps,
  parseHvcC,
  sanitizeHvcC,
  type ParsedHvcC,
} from '../demuxer/hevc-nal-converter';

export interface HeicColorInfo {
  colourPrimaries: number;
  transferCharacteristics: number;
  matrixCoefficients: number;
  fullRange: boolean;
}

export interface HeicCleanAperture {
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
}

export interface HeicTile {
  row: number;
  col: number;
  width: number;
  height: number;
  data: Uint8Array;
  hvcCBytes: Uint8Array;
  parsedHvcC: ParsedHvcC;
  codec: string;
  bitDepth: 8 | 10;
}

export type HeicTransformStep =
  | { type: 'clap'; clap: HeicCleanAperture }
  | { type: 'irot'; angleDegCcw: 0 | 90 | 180 | 270 }
  | { type: 'imir'; axis: 'vertical' | 'horizontal' };

export interface ParsedHeicPlane {
  outputWidth: number;
  outputHeight: number;
  cols: number;
  rows: number;
  tiles: HeicTile[];
  bitDepth: 8 | 10;
  codec: string;
  transforms: HeicTransformStep[];
  colorInfo?: HeicColorInfo;
}

export interface ParsedHeicImage extends ParsedHeicPlane {
  primaryItemId: number;
  isGrid: boolean;
  alpha?: ParsedHeicPlane;
}

interface BoxSpan {
  type: string;
  boxStart: number;
  boxEnd: number;
  dataStart: number;
  dataEnd: number;
}

interface IlocExtent {
  offset: number;
  length: number;
}

interface IlocEntry {
  constructionMethod: number;
  baseOffset: number;
  extents: IlocExtent[];
}

interface IpcoProp {
  type: string;
  payload: Uint8Array;
}

interface ItemProperties {
  hvcCBytes?: Uint8Array;
  width?: number;
  height?: number;
  irotDeg?: 0 | 90 | 180 | 270;
  imirAxis?: 'vertical' | 'horizontal';
  clapRaw?: {
    widthN: number;
    widthD: number;
    heightN: number;
    heightD: number;
    horizOffN: number;
    horizOffD: number;
    vertOffN: number;
    vertOffD: number;
  };
  colorInfo?: HeicColorInfo;
  auxUrn?: string;
  transformOrder: Array<'clap' | 'irot' | 'imir'>;
}

const HEVC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx']);
const HEIF_STRUCTURAL_BRANDS = new Set(['mif1', 'msf1']);
const EXCLUDED_BRANDS = new Set(['avif', 'avis', 'crx ', 'jp2 ']);

function readFourCC(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(
    buf[offset],
    buf[offset + 1],
    buf[offset + 2],
    buf[offset + 3],
  );
}

function readU16(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 8) | buf[offset + 1]) >>> 0;
}

function readU32(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function readI32(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] << 24) |
    (buf[offset + 1] << 16) |
    (buf[offset + 2] << 8) |
    buf[offset + 3]
  );
}

function readU64(buf: Uint8Array, offset: number): number {
  const hi = readU32(buf, offset);
  const lo = readU32(buf, offset + 4);
  return hi * 4294967296 + lo;
}

function readUintN(buf: Uint8Array, offset: number, size: number): number {
  if (size === 0) return 0;
  if (size === 1) return buf[offset];
  if (size === 2) return readU16(buf, offset);
  if (size === 4) return readU32(buf, offset);
  if (size === 8) return readU64(buf, offset);
  let val = 0;
  for (let i = 0; i < size; i++) {
    val = val * 256 + buf[offset + i];
  }
  return val;
}

function readNullTerminatedAscii(buf: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i++) {
    if (buf[i] === 0) break;
    out += String.fromCharCode(buf[i]);
  }
  return out;
}

function* iterBoxes(
  buf: Uint8Array,
  start: number,
  end: number,
): Generator<BoxSpan> {
  let cursor = start;
  while (cursor + 8 <= end) {
    const rawSize = readU32(buf, cursor);
    const type = readFourCC(buf, cursor + 4);
    let headerSize = 8;
    let boxEnd: number;

    if (rawSize === 0) {
      boxEnd = end;
    } else if (rawSize === 1) {
      if (cursor + 16 > end) break;
      const largeSize = readU64(buf, cursor + 8);
      headerSize = 16;
      boxEnd = Math.min(end, cursor + largeSize);
    } else {
      if (rawSize < 8) break;
      boxEnd = Math.min(end, cursor + rawSize);
    }

    if (boxEnd < cursor + headerSize) break;
    yield {
      type,
      boxStart: cursor,
      boxEnd,
      dataStart: cursor + headerSize,
      dataEnd: boxEnd,
    };
    if (boxEnd <= cursor) break;
    cursor = boxEnd;
  }
}

/**
 * Fast-check whether a buffer starts with a HEIC / HEIF `ftyp` header.
 * Excludes AVIF (`avif` / `avis`) even when `mif1` appears in compatible_brands.
 */
export function isHeicBuffer(data: Uint8Array): boolean {
  if (data.byteLength < 12) return false;
  const ftypSize = readU32(data, 0);
  const ftypType = readFourCC(data, 4);
  if (ftypType !== 'ftyp') return false;

  const boxEnd = ftypSize === 0 ? data.byteLength : Math.min(data.byteLength, ftypSize);
  if (boxEnd < 12) return false;

  const brands: string[] = [readFourCC(data, 8)];
  for (let pos = 16; pos + 4 <= boxEnd; pos += 4) {
    brands.push(readFourCC(data, pos));
  }

  if (brands.some((b) => HEVC_BRANDS.has(b))) {
    return true;
  }
  if (
    brands.some((b) => HEIF_STRUCTURAL_BRANDS.has(b)) &&
    !brands.some((b) => EXCLUDED_BRANDS.has(b))
  ) {
    return true;
  }
  return false;
}

function buildCodecAndBitDepth(hvcCBytes: Uint8Array): {
  parsedHvcC: ParsedHvcC;
  codec: string;
  bitDepth: 8 | 10;
  spsWidth: number;
  spsHeight: number;
} {
  const parsedHvcC = parseHvcC(hvcCBytes);
  let codec = `hvc1.${parsedHvcC.generalProfileIdc}.6.L${parsedHvcC.generalLevelIdc}.B0`;
  let bitDepth: 8 | 10 = parsedHvcC.bitDepthLuma;
  let spsWidth = 0;
  let spsHeight = 0;

  const sps = parsedHvcC.paramSets.find(
    (ps) => ps.byteLength > 0 && ((ps[0] >> 1) & 0x3f) === 33,
  );
  if (sps) {
    try {
      const parsedSps = parseHevcSps(sps);
      codec = parsedSps.codec;
      spsWidth = parsedSps.width;
      spsHeight = parsedSps.height;
      if (parsedSps.bitDepthLumaMinus8 > 0) {
        bitDepth = 10;
      }
    } catch {
      // Keep fallback values from hvcC header
    }
  }

  return { parsedHvcC, codec, bitDepth, spsWidth, spsHeight };
}

function buildTransforms(
  props: ItemProperties,
  itemWidth: number,
  itemHeight: number,
): HeicTransformStep[] {
  const steps: HeicTransformStep[] = [];
  for (const kind of props.transformOrder) {
    if (kind === 'clap' && props.clapRaw && props.clapRaw.widthD > 0 && props.clapRaw.heightD > 0) {
      const c = props.clapRaw;
      const cropW = Math.round(c.widthN / c.widthD);
      const cropH = Math.round(c.heightN / c.heightD);
      const horizOff = c.horizOffD !== 0 ? c.horizOffN / c.horizOffD : 0;
      const vertOff = c.vertOffD !== 0 ? c.vertOffN / c.vertOffD : 0;
      const offsetX = Math.max(0, Math.round(itemWidth / 2 + horizOff - cropW / 2));
      const offsetY = Math.max(0, Math.round(itemHeight / 2 + vertOff - cropH / 2));
      const clampedW = Math.max(1, Math.min(itemWidth - offsetX, cropW));
      const clampedH = Math.max(1, Math.min(itemHeight - offsetY, cropH));
      if (clampedW < itemWidth || clampedH < itemHeight || offsetX > 0 || offsetY > 0) {
        steps.push({
          type: 'clap',
          clap: { width: clampedW, height: clampedH, offsetX, offsetY },
        });
      }
    } else if (kind === 'irot' && props.irotDeg !== undefined && props.irotDeg !== 0) {
      steps.push({ type: 'irot', angleDegCcw: props.irotDeg });
    } else if (kind === 'imir' && props.imirAxis) {
      steps.push({ type: 'imir', axis: props.imirAxis });
    }
  }
  return steps;
}

/**
 * Parse a HEIC / HEIF file into primary HEVC coded image (single item or tile grid),
 * transform operations (`clap` / `irot` / `imir`), color matrix metadata, and optional alpha plane.
 */
export function parseHeic(data: Uint8Array): ParsedHeicImage {
  if (!isHeicBuffer(data)) {
    throw new Error('Not a valid HEIC/HEIF file');
  }

  let metaSpan: BoxSpan | null = null;
  for (const top of iterBoxes(data, 0, data.byteLength)) {
    if (top.type === 'meta') {
      metaSpan = top;
      break;
    }
  }
  if (!metaSpan || metaSpan.dataStart + 4 > metaSpan.dataEnd) {
    throw new Error('HEIC file is missing meta box');
  }

  let primaryItemId: number | null = null;
  const itemTypes = new Map<number, string>();
  const ilocEntries = new Map<number, IlocEntry>();
  const dimgMap = new Map<number, number[]>();
  const auxlByTarget = new Map<number, number[]>();
  const ipcoProps: Array<IpcoProp | null> = [null]; // 1-based index
  const ipmaMap = new Map<number, number[]>();
  let idatSlice: Uint8Array = new Uint8Array(0);

  for (const box of iterBoxes(data, metaSpan.dataStart + 4, metaSpan.dataEnd)) {
    const s = box.dataStart;
    const e = box.dataEnd;

    if (box.type === 'pitm' && s + 6 <= e) {
      const version = data[s];
      primaryItemId = version === 0 ? readU16(data, s + 4) : s + 8 <= e ? readU32(data, s + 4) : null;
    } else if (box.type === 'idat') {
      idatSlice = data.subarray(s, e);
    } else if (box.type === 'iinf' && s + 6 <= e) {
      const version = data[s];
      const childOffset = version === 0 ? s + 6 : s + 8;
      for (const child of iterBoxes(data, childOffset, e)) {
        if (child.type !== 'infe' || child.dataStart + 4 > child.dataEnd) continue;
        const iv = data[child.dataStart];
        let p = child.dataStart + 4;
        if (iv === 2 || iv === 3) {
          const itemId = iv === 2 ? readU16(data, p) : readU32(data, p);
          p += iv === 2 ? 2 : 4;
          p += 2; // item_protection_index
          if (p + 4 <= child.dataEnd) {
            const itemType = readFourCC(data, p);
            itemTypes.set(itemId, itemType);
          }
        }
      }
    } else if (box.type === 'iloc' && s + 8 <= e) {
      const version = data[s];
      let p = s + 4;
      const b0 = data[p++];
      const b1 = data[p++];
      const offsetSize = (b0 >> 4) & 0x0f;
      const lengthSize = b0 & 0x0f;
      const baseOffsetSize = (b1 >> 4) & 0x0f;
      const indexSize = version === 1 || version === 2 ? b1 & 0x0f : 0;

      const itemCount =
        version < 2
          ? p + 2 <= e
            ? readU16(data, p)
            : 0
          : p + 4 <= e
            ? readU32(data, p)
            : 0;
      p += version < 2 ? 2 : 4;

      for (let i = 0; i < itemCount && p < e; i++) {
        const itemId = version < 2 ? readU16(data, p) : readU32(data, p);
        p += version < 2 ? 2 : 4;

        let constructionMethod = 0;
        if (version === 1 || version === 2) {
          constructionMethod = readU16(data, p) & 0x0f;
          p += 2;
        }
        p += 2; // data_reference_index
        const baseOffset = readUintN(data, p, baseOffsetSize);
        p += baseOffsetSize;
        const extentCount = readU16(data, p);
        p += 2;

        const extents: IlocExtent[] = [];
        for (let k = 0; k < extentCount && p < e; k++) {
          if ((version === 1 || version === 2) && indexSize > 0) {
            p += indexSize;
          }
          const offset = readUintN(data, p, offsetSize);
          p += offsetSize;
          const length = readUintN(data, p, lengthSize);
          p += lengthSize;
          extents.push({ offset, length });
        }

        ilocEntries.set(itemId, { constructionMethod, baseOffset, extents });
      }
    } else if (box.type === 'iref' && s + 4 <= e) {
      const version = data[s];
      const idSize = version === 0 ? 2 : 4;
      for (const refBox of iterBoxes(data, s + 4, e)) {
        let p = refBox.dataStart;
        while (p + idSize + 2 <= refBox.dataEnd) {
          const fromId = idSize === 2 ? readU16(data, p) : readU32(data, p);
          p += idSize;
          const refCount = readU16(data, p);
          p += 2;
          const toIds: number[] = [];
          for (let k = 0; k < refCount && p + idSize <= refBox.dataEnd; k++) {
            toIds.push(idSize === 2 ? readU16(data, p) : readU32(data, p));
            p += idSize;
          }
          if (refBox.type === 'dimg') {
            const existing = dimgMap.get(fromId) ?? [];
            dimgMap.set(fromId, [...existing, ...toIds]);
          } else if (refBox.type === 'auxl') {
            for (const targetId of toIds) {
              const list = auxlByTarget.get(targetId) ?? [];
              list.push(fromId);
              auxlByTarget.set(targetId, list);
            }
          }
        }
      }
    } else if (box.type === 'iprp') {
      for (const sub of iterBoxes(data, s, e)) {
        if (sub.type === 'ipco') {
          for (const prop of iterBoxes(data, sub.dataStart, sub.dataEnd)) {
            ipcoProps.push({
              type: prop.type,
              payload: data.subarray(prop.dataStart, prop.dataEnd),
            });
          }
        } else if (sub.type === 'ipma' && sub.dataStart + 8 <= sub.dataEnd) {
          const version = data[sub.dataStart];
          const flags = readU32(data, sub.dataStart) & 0x00ffffff;
          let p = sub.dataStart + 4;
          const entryCount = readU32(data, p);
          p += 4;
          const idSize = version < 1 ? 2 : 4;
          const longProp = (flags & 1) !== 0;

          for (let i = 0; i < entryCount && p + idSize < sub.dataEnd; i++) {
            const itemId = idSize === 2 ? readU16(data, p) : readU32(data, p);
            p += idSize;
            const assocCount = data[p++];
            const propList = ipmaMap.get(itemId) ?? [];
            for (let k = 0; k < assocCount && p < sub.dataEnd; k++) {
              let propIdx: number;
              if (longProp && p + 2 <= sub.dataEnd) {
                propIdx = readU16(data, p) & 0x7fff;
                p += 2;
              } else {
                propIdx = data[p++] & 0x7f;
              }
              if (propIdx > 0) {
                propList.push(propIdx);
              }
            }
            ipmaMap.set(itemId, propList);
          }
        }
      }
    }
  }

  if (primaryItemId === null) {
    throw new Error('HEIC meta box is missing primary item (pitm)');
  }

  const readItemBytes = (itemId: number): Uint8Array => {
    const loc = ilocEntries.get(itemId);
    if (!loc || loc.extents.length === 0) {
      throw new Error(`Missing iloc extents for item ${itemId}`);
    }
    const source = loc.constructionMethod === 1 ? idatSlice : data;
    if (loc.constructionMethod !== 0 && loc.constructionMethod !== 1) {
      throw new Error(
        `Unsupported iloc construction method ${loc.constructionMethod} for item ${itemId}`,
      );
    }

    if (loc.extents.length === 1) {
      const ext = loc.extents[0];
      const absStart = loc.baseOffset + ext.offset;
      const absEnd = Math.min(source.byteLength, absStart + ext.length);
      if (absStart < 0 || absStart >= source.byteLength || absEnd <= absStart) {
        throw new Error(`Invalid iloc byte range for item ${itemId}`);
      }
      return source.subarray(absStart, absEnd);
    }

    let totalLen = 0;
    for (const ext of loc.extents) {
      totalLen += ext.length;
    }
    const out = new Uint8Array(totalLen);
    let wp = 0;
    for (const ext of loc.extents) {
      const absStart = loc.baseOffset + ext.offset;
      const absEnd = Math.min(source.byteLength, absStart + ext.length);
      if (absStart >= 0 && absEnd > absStart) {
        const slice = source.subarray(absStart, absEnd);
        out.set(slice, wp);
        wp += slice.byteLength;
      }
    }
    return wp === totalLen ? out : out.subarray(0, wp);
  };

  const getItemProps = (itemId: number): ItemProperties => {
    const indices = ipmaMap.get(itemId) ?? [];
    const props: ItemProperties = { transformOrder: [] };
    for (const idx of indices) {
      const prop = ipcoProps[idx];
      if (!prop) continue;
      const pl = prop.payload;
      if (prop.type === 'hvcC' && pl.byteLength >= 23) {
        props.hvcCBytes = sanitizeHvcC(pl.slice());
      } else if (prop.type === 'ispe' && pl.byteLength >= 12) {
        props.width = readU32(pl, 4);
        props.height = readU32(pl, 8);
      } else if (prop.type === 'irot' && pl.byteLength >= 1) {
        props.irotDeg = ((pl[0] & 0x03) * 90) as 0 | 90 | 180 | 270;
        props.transformOrder.push('irot');
      } else if (prop.type === 'imir' && pl.byteLength >= 1) {
        props.imirAxis = (pl[0] & 0x01) === 0 ? 'vertical' : 'horizontal';
        props.transformOrder.push('imir');
      } else if (prop.type === 'clap' && pl.byteLength >= 32) {
        props.clapRaw = {
          widthN: readU32(pl, 0),
          widthD: readU32(pl, 4),
          heightN: readU32(pl, 8),
          heightD: readU32(pl, 12),
          horizOffN: readI32(pl, 16),
          horizOffD: readI32(pl, 20),
          vertOffN: readI32(pl, 24),
          vertOffD: readI32(pl, 28),
        };
        props.transformOrder.push('clap');
      } else if (prop.type === 'colr' && pl.byteLength >= 11 && readFourCC(pl, 0) === 'nclx') {
        props.colorInfo = {
          colourPrimaries: readU16(pl, 4),
          transferCharacteristics: readU16(pl, 6),
          matrixCoefficients: readU16(pl, 8),
          fullRange: (pl[10] & 0x80) !== 0,
        };
      } else if (prop.type === 'auxC' && pl.byteLength > 4) {
        props.auxUrn = readNullTerminatedAscii(pl, 4, pl.byteLength);
      }
    }
    return props;
  };

  const resolveIden = (startId: number): { itemId: number; props: ItemProperties } => {
    let curId = startId;
    const mergedProps = getItemProps(curId);
    for (let hop = 0; hop < 4; hop++) {
      if (itemTypes.get(curId) !== 'iden') break;
      const refs = dimgMap.get(curId);
      if (!refs || refs.length === 0) break;
      curId = refs[0];
      const targetProps = getItemProps(curId);
      mergedProps.hvcCBytes ??= targetProps.hvcCBytes;
      mergedProps.width ??= targetProps.width;
      mergedProps.height ??= targetProps.height;
      mergedProps.colorInfo ??= targetProps.colorInfo;
    }
    return { itemId: curId, props: mergedProps };
  };

  const buildPlane = (rootId: number): { plane: ParsedHeicPlane; isGrid: boolean } => {
    const resolvedRoot = resolveIden(rootId);
    const rootType = itemTypes.get(resolvedRoot.itemId);
    const rootProps = resolvedRoot.props;

    if (rootType === 'hvc1') {
      if (!rootProps.hvcCBytes) {
        throw new Error(`HEIC image item ${resolvedRoot.itemId} is missing hvcC property`);
      }
      const meta = buildCodecAndBitDepth(rootProps.hvcCBytes);
      const w = rootProps.width || meta.spsWidth;
      const h = rootProps.height || meta.spsHeight;
      if (w <= 0 || h <= 0) {
        throw new Error(`HEIC image item ${resolvedRoot.itemId} has invalid dimensions`);
      }
      const itemBytes = readItemBytes(resolvedRoot.itemId);
      const tile: HeicTile = {
        row: 0,
        col: 0,
        width: w,
        height: h,
        data: itemBytes,
        hvcCBytes: rootProps.hvcCBytes,
        parsedHvcC: meta.parsedHvcC,
        codec: meta.codec,
        bitDepth: meta.bitDepth,
      };
      return {
        isGrid: false,
        plane: {
          outputWidth: w,
          outputHeight: h,
          cols: 1,
          rows: 1,
          tiles: [tile],
          bitDepth: meta.bitDepth,
          codec: meta.codec,
          transforms: buildTransforms(rootProps, w, h),
          colorInfo: rootProps.colorInfo,
        },
      };
    }

    if (rootType === 'grid') {
      const gridDesc = readItemBytes(resolvedRoot.itemId);
      if (gridDesc.byteLength < 8) {
        throw new Error(`Invalid HEIC grid descriptor length: ${gridDesc.byteLength}`);
      }
      const flags = gridDesc[1];
      const rows = gridDesc[2] + 1;
      const cols = gridDesc[3] + 1;
      const fieldSize = (flags & 1) !== 0 ? 4 : 2;
      if (gridDesc.byteLength < 4 + fieldSize * 2) {
        throw new Error('Truncated HEIC grid descriptor dimensions');
      }
      const outputWidth =
        readUintN(gridDesc, 4, fieldSize) || rootProps.width || 0;
      const outputHeight =
        readUintN(gridDesc, 4 + fieldSize, fieldSize) || rootProps.height || 0;

      const refs = dimgMap.get(resolvedRoot.itemId) ?? [];
      if (refs.length < rows * cols) {
        throw new Error(
          `HEIC grid expects ${rows * cols} tiles, got ${refs.length}`,
        );
      }

      const tiles: HeicTile[] = [];
      let maxBitDepth: 8 | 10 = 8;
      let primaryCodec = '';
      let planeColor = rootProps.colorInfo;

      for (let idx = 0; idx < rows * cols; idx++) {
        const rawTileId = refs[idx];
        const tileResolved = resolveIden(rawTileId);
        const tileType = itemTypes.get(tileResolved.itemId);
        if (tileType !== 'hvc1') {
          throw new Error(
            `Unsupported HEIC tile item type "${tileType ?? 'unknown'}" for tile ${tileResolved.itemId}`,
          );
        }
        const tileProps = tileResolved.props;
        if (!tileProps.hvcCBytes) {
          throw new Error(`HEIC tile ${tileResolved.itemId} is missing hvcC property`);
        }
        const meta = buildCodecAndBitDepth(tileProps.hvcCBytes);
        if (meta.bitDepth === 10) maxBitDepth = 10;
        if (!primaryCodec) primaryCodec = meta.codec;
        planeColor ??= tileProps.colorInfo;

        const tw = tileProps.width || meta.spsWidth;
        const th = tileProps.height || meta.spsHeight;
        tiles.push({
          row: Math.floor(idx / cols),
          col: idx % cols,
          width: tw,
          height: th,
          data: readItemBytes(tileResolved.itemId),
          hvcCBytes: tileProps.hvcCBytes,
          parsedHvcC: meta.parsedHvcC,
          codec: meta.codec,
          bitDepth: meta.bitDepth,
        });
      }

      return {
        isGrid: true,
        plane: {
          outputWidth,
          outputHeight,
          cols,
          rows,
          tiles,
          bitDepth: maxBitDepth,
          codec: primaryCodec,
          transforms: buildTransforms(rootProps, outputWidth, outputHeight),
          colorInfo: planeColor,
        },
      };
    }

    throw new Error(
      `Unsupported HEIC primary image type "${rootType ?? 'unknown'}" (item ${resolvedRoot.itemId})`,
    );
  };

  const primary = buildPlane(primaryItemId);

  // Locate optional alpha auxiliary item (associated with pitm or its iden target)
  const auxCandidates = [
    ...(auxlByTarget.get(primaryItemId) ?? []),
    ...(auxlByTarget.get(resolveIden(primaryItemId).itemId) ?? []),
  ];
  let alphaPlane: ParsedHeicPlane | undefined;
  for (const auxId of auxCandidates) {
    const auxProps = getItemProps(auxId);
    const urn = auxProps.auxUrn?.toLowerCase() ?? '';
    if (urn.includes('alpha') || urn.includes('auxid:1')) {
      try {
        alphaPlane = buildPlane(auxId).plane;
      } catch {
        // Ignore unsupported auxiliary alpha representations
      }
      break;
    }
  }

  return {
    primaryItemId,
    isGrid: primary.isGrid,
    ...primary.plane,
    alpha: alphaPlane,
  };
}
