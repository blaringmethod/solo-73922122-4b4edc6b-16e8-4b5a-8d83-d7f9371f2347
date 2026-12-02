/**
 * 极简 PNG 解码器：只服务于本项目的“8 位灰度 PNG”载入契约。
 *
 * - 自行解析 PNG chunk / IHDR / IDAT，使用 DecompressionStream（浏览器与 Node 22 均内置）
 *   做 zlib 解压缩，并实现 PNG 全部 5 种行滤镜（None/Sub/Up/Average/Paeth）。
 * - 严格支持 8 位灰度（color type 0）；对“以 RGB/RGBA 存储但三通道完全相等、不透明”
 *   的灰度 PNG（例如 canvas.toBlob 产物）也予以接受；其余情况抛出中文错误。
 * - 不依赖任何第三方解码库，保证校样计算用的是解码后的原始采样值。
 */

export interface DecodedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  /** 行优先灰度采样，长度 width*height，取值 0..255。 */
  gray: Uint8Array;
}

export class PngDecodeError extends Error {}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i += 1) s += String.fromCharCode(bytes[offset + i]);
  return s;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

async function inflateZlib(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new PngDecodeError('当前运行环境缺少 DecompressionStream，无法解压 PNG。');
  }
  // 复制出独立的 ArrayBuffer 视图，避免 Uint8Array<ArrayBufferLike> 与 BlobPart 的类型摩擦。
  const ab = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  ) as ArrayBuffer;
  const stream = new Blob([ab]).stream().pipeThrough(new DecompressionStream('deflate'));
  const out = await new Response(stream).arrayBuffer();
  return new Uint8Array(out);
}

interface Ihdr {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
}

function parseChunks(bytes: Uint8Array): { ihdr: Ihdr; idat: Uint8Array[] } {
  if (bytes.length < 8) throw new PngDecodeError('文件太小，不是有效的 PNG。');
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new PngDecodeError('PNG 文件签名不正确。');
  }

  let offset = 8;
  let ihdr: Ihdr | null = null;
  const idat: Uint8Array[] = [];

  while (offset + 8 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    const type = ascii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new PngDecodeError(`PNG chunk ${type} 数据不完整。`);
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      if (length !== 13) throw new PngDecodeError('IHDR 长度异常。');
      ihdr = {
        width: readU32BE(data, 0),
        height: readU32BE(data, 4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(new Uint8Array(data));
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4; // 跳过 CRC
  }

  if (!ihdr) throw new PngDecodeError('缺少 IHDR，不是有效的 PNG。');
  if (idat.length === 0) throw new PngDecodeError('缺少 IDAT 图像数据。');
  if (ihdr.compression !== 0) throw new PngDecodeError('不支持的 PNG 压缩方式。');
  if (ihdr.filter !== 0) throw new PngDecodeError('不支持的 PNG 滤波器设置。');
  if (ihdr.interlace !== 0) throw new PngDecodeError('暂不支持隔行扫描（Adam7）PNG。');
  if (ihdr.width === 0 || ihdr.height === 0) throw new PngDecodeError('PNG 尺寸为 0。');

  return { ihdr, idat };
}

/** 解码 8 位灰度 PNG（兼容通道相等的 8 位 RGB/RGBA 灰度图）。 */
export async function decodeGrayPng(input: ArrayBuffer | Uint8Array): Promise<DecodedPng> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const { ihdr, idat } = parseChunks(bytes);
  const { width, height, bitDepth, colorType } = ihdr;

  if (bitDepth !== 8) {
    throw new PngDecodeError(
      `仅支持 8 位灰度 PNG（当前位深 ${bitDepth}）。请先转换为 8 位灰度。`,
    );
  }

  let channels: number;
  if (colorType === 0) channels = 1; // 灰度
  else if (colorType === 2) channels = 3; // RGB
  else if (colorType === 6) channels = 4; // RGBA
  else if (colorType === 4) channels = 2; // 灰度 + Alpha
  else throw new PngDecodeError(`不支持的 PNG 颜色类型 ${colorType}（需要 8 位灰度）。`);

  // 拼接所有 IDAT（可能有多段）
  const idatTotal = idat.reduce((n, c) => n + c.length, 0);
  const zlibData = new Uint8Array(idatTotal);
  let p = 0;
  for (const chunk of idat) {
    zlibData.set(chunk, p);
    p += chunk.length;
  }

  const inflated = await inflateZlib(zlibData);
  const stride = width * channels;
  const expected = height * (1 + stride);
  if (inflated.length < expected) {
    throw new PngDecodeError(`解压后数据长度不足：期望 ${expected}，实际 ${inflated.length}。`);
  }

  // 反滤波，得到按通道排列的原始字节
  const raw = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[src++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const cur = inflated[src++];
      const left = x >= channels ? raw[rowStart + x - channels] : 0;
      const up = y > 0 ? raw[rowStart - stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? raw[rowStart - stride + x - channels] : 0;
      let val: number;
      switch (filter) {
        case 0:
          val = cur;
          break;
        case 1:
          val = cur + left;
          break;
        case 2:
          val = cur + up;
          break;
        case 3:
          val = cur + ((left + up) >> 1);
          break;
        case 4:
          val = cur + paeth(left, up, upLeft);
          break;
        default:
          throw new PngDecodeError(`遇到未知 PNG 行滤镜类型 ${filter}。`);
      }
      raw[rowStart + x] = val & 0xff;
    }
  }

  // 提取/校验灰度平面
  const gray = new Uint8Array(width * height);
  if (colorType === 0) {
    gray.set(raw);
    return { width, height, bitDepth, colorType, gray };
  }

  for (let i = 0; i < width * height; i += 1) {
    const r = raw[i * channels];
    const g = channels >= 3 ? raw[i * channels + 1] : r;
    const b = channels >= 3 ? raw[i * channels + 2] : r;
    const a = channels === 4 ? raw[i * channels + 3] : 255;
    if (colorType === 4) {
      if (a !== 255) {
        throw new PngDecodeError('灰度+Alpha PNG 含透明像素，请先压平为不透明 8 位灰度。');
      }
      gray[i] = r;
    } else if (r === g && g === b && a === 255) {
      gray[i] = r;
    } else {
      throw new PngDecodeError(
        '该 PNG 不是灰度照片（RGB/RGBA 通道不一致或含透明）。请载入 8 位灰度 PNG。',
      );
    }
  }

  return { width, height, bitDepth, colorType, gray };
}
