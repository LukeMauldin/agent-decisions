import { randomBytes } from "node:crypto";

let lastMs = -1;
let lastSeq = 0;

/**
 * An RFC 9562 UUID version 7: a 48-bit Unix millisecond timestamp, then
 * random bits. Within one millisecond a 12-bit counter in `rand_a` keeps IDs
 * from one process strictly increasing (RFC 9562 §6.2, method 1); if the
 * counter overflows, the timestamp advances by one millisecond.
 */
export function randomUUIDv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  let ms = Math.max(Math.floor(now), lastMs);
  let seq: number;
  if (ms === lastMs) {
    seq = lastSeq + 1;
    if (seq > 0xfff) {
      ms += 1;
      seq = (bytes[6] as number) & 0x07;
    }
  } else {
    // Start each millisecond in the lower half of the counter space to leave room for increments.
    seq = (((bytes[6] as number) << 8) | (bytes[7] as number)) & 0x7ff;
  }
  lastMs = ms;
  lastSeq = seq;
  bytes[0] = Math.floor(ms / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ms / 2 ** 32) & 0xff;
  bytes[2] = (ms >>> 24) & 0xff;
  bytes[3] = (ms >>> 16) & 0xff;
  bytes[4] = (ms >>> 8) & 0xff;
  bytes[5] = ms & 0xff;
  bytes[6] = 0x70 | ((seq >>> 8) & 0x0f);
  bytes[7] = seq & 0xff;
  bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
