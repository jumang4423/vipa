import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode } from 'fast-png';
import decode, { init as initDecoder } from '@jsquash/jpeg/decode.js';
import jpegDecoder from '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm';
import { compact } from '../src/media.js';

initDecoder(jpegDecoder);

function white(width = 40, height = 20) {
  return encode({ width, height, data: new Uint8Array(width * height * 4).fill(255) });
}

function redAt(image, x, y) {
  return image.data[(image.width * y + x) * 4];
}

function withExif(jpeg, orientation) {
  const payload = Buffer.from('45786966000049492a0008000000010012010300010000000000000000000000', 'hex');
  payload[24] = orientation;
  const bytes = Buffer.from(jpeg);
  return Buffer.concat([
    bytes.subarray(0, 2),
    Buffer.from([255, 225, 0, payload.length + 2]),
    payload,
    bytes.subarray(2),
  ]);
}

test('prepared phone JPEG retains its bytes and typed array boundaries', async () => {
  const jpeg = await compact(white(768, 512));
  assert.ok(jpeg instanceof ArrayBuffer);
  assert.ok(jpeg.byteLength <= 48000);
  const pooled = Buffer.concat([Buffer.from('prefix'), Buffer.from(jpeg), Buffer.from('suffix')]);
  assert.deepEqual(await compact(pooled.subarray(6, -6)), jpeg);
  const resized = await compact(jpeg, 480, 24000);
  const image = await decode(resized);
  assert.deepEqual([image.width, image.height], [480, 320]);
  assert.ok(resized.byteLength <= 24000);
});

test('JPEG EXIF rotation and mirrors apply once and private metadata is removed', async () => {
  const width = 56,
    height = 32;
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    data.fill(0, y * width * 4, y * width * 4 + width * 2);
  }
  const jpeg = await compact(encode({ width, height, data }));
  for (let orientation = 1; orientation <= 8; orientation++) {
    const out = await compact(withExif(jpeg, orientation));
    assert.ok(!Buffer.from(out).includes('Exif'));
    const image = await decode(out);
    assert.deepEqual([image.width, image.height], orientation >= 5 ? [height, width] : [width, height]);
    const reversed = [2, 3, 7, 8].includes(orientation);
    assert.equal(redAt(image, 4, 4) > 200, reversed);
    assert.equal(redAt(image, image.width - 5, image.height - 5) > 200, !reversed);
  }
  const privateTrailer = Buffer.concat([Buffer.from(jpeg), Buffer.from('do not share')]);
  assert.ok(!Buffer.from(await compact(privateTrailer)).includes('do not share'));
});

test('PNG metadata is discarded and WebP lossy and lossless frames decode', async () => {
  const gray = encode({
    width: 5,
    height: 3,
    channels: 1,
    data: new Uint8Array(15).fill(124),
    text: { Comment: 'private tag' },
  });
  const jpeg = await compact(gray);
  assert.ok(!Buffer.from(jpeg).includes('private tag'));
  assert.ok(Math.abs(redAt(await decode(jpeg), 1, 1) - 124) < 5);
  // Synthetic all-white 24x32 frames from @jsquash/webp.
  for (const sample of [
    'UklGRjIAAABXRUJQVlA4ICYAAADQAgCdASoYACAAPpFEnUqlo6KhqAgAsBIJaQAAPaOgAP74TQAAAA==',
    'UklGRh4AAABXRUJQVlA4TBEAAAAvF8AHAAfQ//73v/+BiOh/AAA=',
  ]) {
    const image = await decode(await compact(Buffer.from(sample, 'base64')));
    assert.deepEqual([image.width, image.height], [24, 32]);
    assert.ok(redAt(image, 10, 10) > 240);
  }
});

test('Story previews fit a 9:16 canvas with black padding and local top/bottom lettering', async () => {
  const source = white(320, 180);
  const text = '豆とパン\nLunch';
  for (const options of [{}, { text, top: true }, { text, top: false }]) {
    const jpeg = await compact(source, 480, 24000, { story: true, ...options });
    assert.ok(jpeg.byteLength <= 24000);
    const image = await decode(jpeg);
    assert.deepEqual([image.width, image.height], [270, 480]);
    assert.ok(redAt(image, 135, 10) < 10);
    assert.ok(redAt(image, 135, 240) > 240);
    function bright(start) {
      let count = 0;
      for (let y = start; y < start + 100; y++)
        for (let x = 0; x < 270; x++) {
          if (redAt(image, x, y) > 155) count++;
        }
      return count;
    }
    assert.equal(bright(20) > 80, options.top === true);
    assert.equal(bright(360) > 80, options.top === false);
  }
  for (const invalid of ['a'.repeat(201), ' ', 'x\0y', 'a\n'.repeat(100)])
    await assert.rejects(compact(source, 480, 24000, { story: true, text: invalid }));
});

test('a detailed frame is reduced until it fits the wire budget', async () => {
  const data = new Uint8Array(384 * 256 * 4);
  let state = 13;
  for (let i = 0; i < data.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    data[i] = state >>> 24;
  }
  const jpeg = await compact(encode({ width: 384, height: 256, data }), 480, 3000);
  assert.ok(jpeg.byteLength <= 3000);
  assert.ok((await decode(jpeg)).width < 384);
  await assert.rejects(compact(white(1, 1), 1, 16));
});

test('reject malformed data, missing end markers and oversized headers before expensive decoding', async () => {
  const png = white();
  const jpeg = await compact(png);
  const huge = png.slice();
  new DataView(huge.buffer, huge.byteOffset, huge.byteLength).setUint32(16, 0x70000000);
  await assert.rejects(compact(huge), /too large/);
  await assert.rejects(compact(Buffer.from('ffd8ffc00011083000300001011100', 'hex')));
  for (const value of [
    null,
    '',
    new ArrayBuffer(),
    png.subarray(0, -1),
    jpeg.slice(0, -2),
    Buffer.from('invalid'),
    Buffer.from('GIF89a'),
    Buffer.from('RIFF0000WEBP'),
  ])
    await assert.rejects(compact(value));
});
