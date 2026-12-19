// Only compact private attachments cross the phone or MCP boundary. The local CLI
// downsizes full camera files before upload. Keep codec allocations inside 128 MB.
import decodeJpeg, { init as initJpegDecoder } from '@jsquash/jpeg/decode.js';
import encodeJpeg, { init as initJpegEncoder } from '@jsquash/jpeg/encode.js';
import decodeWebP, { init as initWebPDecoder } from '@jsquash/webp/decode.js';
import jpegDecoder from '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm';
import jpegEncoder from '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm';
import webpDecoder from '@jsquash/webp/codec/dec/webp_dec.wasm';
import { decode as decodePng, convertIndexedToRgb } from 'fast-png';
import { chars, glyphs } from '../generated/font.js';

function invalid() {
  throw new Error('Invalid photo');
}
function dimensions(width, height) {
  if (!width || !height) invalid();
  if (width * height > 4_000_000 || Math.max(width, height) > 16_000) throw new Error('Photo too large');
  return { width, height };
}
function tag(bytes, pos, count = 4) {
  return String.fromCharCode(...bytes.subarray(pos, pos + count));
}

// Read only the orientation of the primary image. Never propagate EXIF data.
function orientation(bytes) {
  if (tag(bytes, 0, 6) === 'Exif\0\0') bytes = bytes.subarray(6);
  const endian = tag(bytes, 0, 2);
  if (bytes.length < 8 || !['II', 'MM'].includes(endian)) return 1;
  const little = endian === 'II';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.getUint16(2, little) !== 42) return 1;
  const start = view.getUint32(4, little);
  if (start + 2 > bytes.length) return 1;
  const end = Math.min(bytes.length, start + 2 + view.getUint16(start, little) * 12);
  for (let i = start + 2; i + 12 <= end; i += 12) {
    if (view.getUint16(i, little) !== 0x112 || view.getUint16(i + 2, little) !== 3) continue;
    const value = view.getUint16(i + 8, little);
    if (value >= 1 && value <= 8) return value;
  }
  return 1;
}

function jpegInfo(bytes, view) {
  let size,
    rotate = 1,
    clean = true,
    scan = false;
  for (let i = 2; i < bytes.length;) {
    if (bytes[i] !== 0xff) {
      if (!scan) invalid();
      i++;
      continue;
    }
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i++];
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    if (marker === 0xd9) {
      if (!size || !scan) invalid();
      return { ...size, rotate, clean: clean && i === bytes.length };
    }
    if (i + 2 > bytes.length) invalid();
    const length = view.getUint16(i);
    if (length < 2 || i + length > bytes.length) invalid();
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (size || length < 8) invalid();
      size = dimensions(view.getUint16(i + 5), view.getUint16(i + 3));
    } else if (marker === 0xda) {
      if (!size) invalid();
      scan = true;
    } else if (marker === 0xe1) {
      clean = false;
      if (tag(bytes, i + 2, 6) === 'Exif\0\0') rotate = orientation(bytes.subarray(i + 2, i + length));
    } else if (
      marker === 0xe0 &&
      length === 16 &&
      tag(bytes, i + 2, 5) === 'JFIF\0' &&
      !bytes[i + 14] &&
      !bytes[i + 15]
    ) {
      // The handset's standard JFIF segment has no thumbnail or identifying metadata.
    } else if (![0xc4, 0xdb, 0xdd].includes(marker)) clean = false;
    i += length;
  }
  invalid();
}

function webpInfo(bytes, view) {
  if (view.getUint32(4, true) + 8 !== bytes.length) invalid();
  let size,
    rotate = 1;
  for (let i = 12; i + 8 <= bytes.length;) {
    const type = tag(bytes, i);
    const length = view.getUint32(i + 4, true);
    i += 8;
    if (i + length > bytes.length) invalid();
    if (type === 'VP8 ' || type === 'VP8L') {
      if (size) invalid();
      if (type === 'VP8 ') {
        if (length < 10 || tag(bytes, i + 3, 3) !== '\x9d\x01\x2a') invalid();
        size = dimensions(view.getUint16(i + 6, true) & 16383, view.getUint16(i + 8, true) & 16383);
      } else {
        if (length < 5 || bytes[i] !== 0x2f) invalid();
        const packed = view.getUint32(i + 1, true);
        size = dimensions((packed & 16383) + 1, ((packed >>> 14) & 16383) + 1);
      }
    } else if (type === 'VP8X') {
      if (length !== 10 || bytes[i] & 2) invalid();
      dimensions((view.getUint32(i + 4, true) & 0xffffff) + 1, (view.getUint32(i + 6, true) >>> 8) + 1);
    } else if (type === 'EXIF') rotate = orientation(bytes.subarray(i, i + length));
    i += length + (length & 1);
  }
  if (!size) invalid();
  return { ...size, rotate };
}

function pngInfo(bytes, view) {
  if (tag(bytes, 0, 8) !== '\x89PNG\r\n\x1a\n' || tag(bytes, 12) !== 'IHDR' || view.getUint32(8) !== 13)
    invalid();
  const size = dimensions(view.getUint32(16), view.getUint32(20));
  // Exclude compressed profiles, comments and other ancillary chunks before decoding.
  const onlyPixels = new Uint8Array(bytes.length);
  onlyPixels.set(bytes.subarray(0, 33));
  let offset = 33,
    rotate = 1;
  for (let i = 33; i + 12 <= bytes.length;) {
    const type = tag(bytes, i + 4);
    const end = i + 12 + view.getUint32(i);
    if (end > bytes.length || type === 'IHDR') invalid();
    if (type === 'eXIf') rotate = orientation(bytes.subarray(i + 8, end - 4));
    if (['IDAT', 'PLTE', 'tRNS', 'IEND'].includes(type)) {
      onlyPixels.set(bytes.subarray(i, end), offset);
      offset += end - i;
    }
    if (type === 'IEND') return { ...size, rotate, png: onlyPixels.subarray(0, offset) };
    i = end;
  }
  invalid();
}

function pngPixels(bytes) {
  const png = decodePng(bytes, { checkCrc: true });
  const { width, height, depth, channels } = png;
  const rgba = new Uint8ClampedArray(width * height * 4);
  if (png.palette) {
    const pixels = convertIndexedToRgb(png);
    const stride = pixels.length / (width * height);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += stride) {
      rgba[i] = pixels[p];
      rgba[i + 1] = pixels[p + 1];
      rgba[i + 2] = pixels[p + 2];
      rgba[i + 3] = 255;
    }
  } else if (depth < 8) {
    const mask = (1 << depth) - 1,
      stride = Math.ceil((width * depth) / 8);
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        const byte = png.data[y * stride + Math.floor((x * depth) / 8)];
        const value = (byte >> (8 - depth - ((x * depth) % 8))) & mask;
        rgba[i] = rgba[i + 1] = rgba[i + 2] = (255 * value) / mask;
        rgba[i + 3] = 255;
      }
    }
  } else {
    const bits = depth - 8;
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += channels) {
      rgba[i] = png.data[p] >> bits;
      rgba[i + 1] = channels < 3 ? rgba[i] : png.data[p + 1] >> bits;
      rgba[i + 2] = channels < 3 ? rgba[i] : png.data[p + 2] >> bits;
      rgba[i + 3] = 255;
    }
  }
  return { width, height, data: rgba };
}

let jpegReady = false,
  webpReady = false,
  encoderReady = false;
async function decode(bytes) {
  const view = new DataView(bytes.buffer);
  let info, image;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    info = jpegInfo(bytes, view);
    if (!jpegReady) {
      initJpegDecoder(jpegDecoder);
      jpegReady = true;
    }
    image = await decodeJpeg(bytes.buffer);
  } else if (tag(bytes, 0) === 'RIFF' && tag(bytes, 8) === 'WEBP') {
    info = webpInfo(bytes, view);
    if (!webpReady) {
      initWebPDecoder(webpDecoder);
      webpReady = true;
    }
    image = await decodeWebP(bytes.buffer);
  } else {
    info = pngInfo(bytes, view);
    image = pngPixels(info.png);
  }
  if (
    image.width !== info.width ||
    image.height !== info.height ||
    image.data.length !== 4 * info.width * info.height
  )
    invalid();
  return { image, rotate: info.rotate, clean: info.clean };
}

// Bilinear sampling in the source's display orientation. Preserve framing and
// leave any spare space on the Story canvas black.
function fit(source, rotate, edge, story) {
  const { width: w, height: h, data } = source;
  const sw = rotate >= 5 ? h : w,
    sh = rotate >= 5 ? w : h;
  const scale = story ? Math.min(270 / sw, 480 / sh) : Math.min(1, edge / Math.max(sw, sh));
  if (!story && scale === 1 && rotate === 1) return source;
  const dw = Math.max(1, Math.round(sw * scale)),
    dh = Math.max(1, Math.round(sh * scale));
  const width = story ? 270 : dw,
    height = story ? 480 : dh;
  const ox = (width - dw) >> 1,
    oy = (height - dh) >> 1;
  const out = new Uint8ClampedArray(width * height * 4);
  const [base, dx, dy] = [
    null,
    [0, 1, w],
    [w - 1, -1, w],
    [w * h - 1, -1, -w],
    [w * (h - 1), 1, -w],
    [0, w, 1],
    [w * (h - 1), -w, 1],
    [w * h - 1, -w, -1],
    [w - 1, w, -1],
  ][rotate];
  for (let y = 0; y < dh; y++) {
    const sy = Math.max(0, ((y + 0.5) * sh) / dh - 0.5);
    const iy = Math.floor(sy),
      fy = sy - iy,
      stepY = iy + 1 < sh ? dy * 4 : 0;
    for (let x = 0, p = 4 * ((y + oy) * width + ox); x < dw; x++, p += 4) {
      const sx = Math.max(0, ((x + 0.5) * sw) / dw - 0.5);
      const ix = Math.floor(sx),
        fx = sx - ix,
        stepX = ix + 1 < sw ? dx * 4 : 0;
      const at = 4 * (base + ix * dx + iy * dy);
      for (let c = 0; c < 3; c++) {
        const a = at + c,
          b = a + stepY;
        out[p + c] =
          (data[a] * (1 - fx) + data[a + stepX] * fx) * (1 - fy) +
          (data[b] * (1 - fx) + data[b + stepX] * fx) * fy;
      }
      out[p + 3] = 255;
    }
  }
  return { width, height, data: out };
}

let font;
function overlay(image, text, top) {
  if (!text.trim() || [...text].length > 200 || text.includes('\0'))
    throw new Error('Supply 1–200 characters for the Story overlay');
  font ??= atob(glyphs);
  const { data, width, height } = image;
  const offsets = [...text.replace(/\r\n?/g, '\n')].map((char) => {
    if (char === '\n') return -1;
    const index = chars.indexOf(char);
    if (index < 0) throw new Error('Unsupported character in Story overlay');
    return index * 9;
  });
  for (const scale of [3, 2]) {
    const lines = [[]];
    let lineWidth = 0;
    for (const pos of offsets) {
      const advance = pos === -1 ? 0 : font.charCodeAt(pos) * scale;
      if (pos === -1 || lineWidth + advance > width - 24) {
        lines.push([]);
        lineWidth = 0;
      }
      if (pos !== -1) lines.at(-1).push({ pos, x: lineWidth, advance });
      lineWidth += advance;
    }
    const block = lines.length * 10 * scale;
    if (block > height - 82) continue;
    const y0 = top ? 40 : height - block - 40;
    for (let y = y0 - 4; y < y0 + block + 4; y++) {
      for (let i = 4 * (y * width + 6); i < 4 * ((y + 1) * width - 6); i++) data[i] *= 0.22;
    }
    for (const [line, glyphRun] of lines.entries()) {
      const last = glyphRun.at(-1);
      if (!last) continue;
      const left = Math.floor((width - last.x - last.advance) / 2);
      const baseline = y0 + (line * 10 + 1) * scale;
      for (const { pos, x } of glyphRun) {
        for (let y = 0; y < 8; y++) {
          const row = font.charCodeAt(pos + 1 + y);
          for (let col = 0; col < 8; col++) {
            if (!(row & (1 << col))) continue;
            for (let j = 0; j < scale; j++) {
              const p = 4 * ((baseline + scale * y + j) * width + left + x + col * scale);
              data.fill(255, p, p + scale * 4);
            }
          }
        }
      }
    }
    return;
  }
  throw new Error('Shorten the Story overlay');
}

export async function compact(
  raw,
  edge = 768,
  budget = 48000,
  { story = false, text = '', top = false } = {},
) {
  if (
    !(raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) ||
    !raw.byteLength ||
    raw.byteLength > 16_000_000 ||
    !Number.isInteger(edge) ||
    edge < 1 ||
    !Number.isInteger(budget) ||
    budget < 1
  )
    invalid();
  const bytes =
    raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
  const { image, rotate, clean } = await decode(bytes);
  // Ordinary Android uploads have already been oriented, stripped and encoded.
  if (clean && !story && Math.max(image.width, image.height) <= edge && bytes.length <= budget)
    return bytes.buffer;
  let frame = fit(image, rotate, edge, story);
  if (story && text) overlay(frame, text, top);
  if (!encoderReady) {
    initJpegEncoder(jpegEncoder);
    encoderReady = true;
  }
  for (;;) {
    for (const quality of [78, 60, 42]) {
      const jpeg = await encodeJpeg(frame, { quality, baseline: true, progressive: false });
      if (jpeg.byteLength <= budget) return jpeg;
    }
    edge = Math.floor(Math.min(edge, Math.max(frame.width, frame.height)) / 2);
    if (edge < 1) throw new Error('Photo cannot fit the requested size');
    frame = fit(frame, 1, edge, false);
  }
}
