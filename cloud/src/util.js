import { createHash, timingSafeEqual } from 'node:crypto';

export const now = () => Date.now();
export const uid = () => crypto.randomUUID().replaceAll('-', '');
export const digest = (input) =>
  createHash('sha256')
    .update(input instanceof ArrayBuffer ? new Uint8Array(input) : input)
    .digest('hex');
export const iso = (ms = now()) => new Date(ms + 32400000).toISOString().replace(/(?:\.000)?Z$/, '+09:00');
export const day = (ms = now()) => iso(ms).slice(0, 10);
export const clock = (ms = now()) => iso(ms).slice(11, 16);
export const shift = (date, n) => day(Date.parse(date + 'T00:00:00+09:00') + n * 86400000);
export function reportedAt(key, receivedMs) {
  const sent = Number(key.slice(0, 13));
  return /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key) &&
    sent <= receivedMs &&
    receivedMs - sent <= 604800000
    ? sent
    : receivedMs;
}
export function dump(o) {
  return JSON.stringify(o, (_, v) =>
    v && Object.getPrototypeOf(v) === Object.prototype
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export function matches(value, expected) {
  return (
    !!expected &&
    typeof value === 'string' &&
    timingSafeEqual(Buffer.from(digest(value), 'hex'), Buffer.from(digest(expected), 'hex'))
  );
}
export class HttpError extends Error {
  constructor(status, reason = 'Request rejected') {
    super(reason);
    this.status = status;
  }
}
export function check(condition, status = 400) {
  if (!condition) throw new HttpError(status);
}
