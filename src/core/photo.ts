import { decodeGrayPng, PngDecodeError } from './png';
import type { PhotoAsset } from '../types';

/** 题目约定的最长边上限。 */
export const MAX_LONGEST_EDGE = 4096;

let photoSeq = 0;

function nextPhotoId(): string {
  photoSeq += 1;
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    try {
      return `photo-${crypto.randomUUID()}`;
    } catch {
      // 非安全上下文（如 http://局域网IP）下 randomUUID 可能不可用，走兜底。
    }
  }
  return `photo-${Date.now().toString(36)}-${photoSeq}`;
}

/**
 * 从 PNG 字节构建 PhotoAsset：解码灰度 → 校验尺寸 → 重建不透明 RGBA 画布源。
 * 计算使用解码出的原始 gray；渲染使用同源重建的画布，保证所见即所算。
 */
export async function createPhotoAsset(name: string, bytes: ArrayBuffer | Uint8Array): Promise<PhotoAsset> {
  const decoded = await decodeGrayPng(bytes);
  const longest = Math.max(decoded.width, decoded.height);
  if (longest > MAX_LONGEST_EDGE) {
    throw new PngDecodeError(
      `图片最长边为 ${longest} 像素，超过本页约定的 ${MAX_LONGEST_EDGE} 像素上限。`,
    );
  }

  const canvas = document.createElement('canvas');
  canvas.width = decoded.width;
  canvas.height = decoded.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  if (!ctx) throw new Error('无法创建 2D 画布上下文。');

  const imageData = ctx.createImageData(decoded.width, decoded.height);
  const rgba = imageData.data;
  const gray = decoded.gray;
  for (let i = 0; i < gray.length; i += 1) {
    const g = gray[i];
    const o = i * 4;
    rgba[o] = g;
    rgba[o + 1] = g;
    rgba[o + 2] = g;
    rgba[o + 3] = 255;
  }
  ctx.putImageData(imageData, 0, 0);

  const byteLength = bytes instanceof Uint8Array ? bytes.byteLength : bytes.byteLength;

  return {
    id: nextPhotoId(),
    name,
    width: decoded.width,
    height: decoded.height,
    gray,
    source: canvas,
    byteSize: byteLength,
  };
}

/** 从 File 载入（文件选择 / 拖放）。 */
export async function loadPhotoFromFile(file: File): Promise<PhotoAsset> {
  if (!/\.png$/i.test(file.name) && file.type !== 'image/png') {
    throw new PngDecodeError('请选择 PNG 格式的 8 位灰度照片。');
  }
  const buffer = await file.arrayBuffer();
  return createPhotoAsset(file.name, buffer);
}

/** 从同源 URL 载入内置样例。 */
export async function loadPhotoFromUrl(url: string, name: string): Promise<PhotoAsset> {
  const res = await fetch(url, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`样例图片加载失败：HTTP ${res.status}（${url}）`);
  const buffer = await res.arrayBuffer();
  return createPhotoAsset(name, buffer);
}
