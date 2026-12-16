import { describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "../src/uuid.ts";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomUUIDv7", () => {
  test("has the RFC 9562 version and variant and encodes the millisecond timestamp", () => {
    const ms = Date.UTC(2026, 11, 16, 12, 0, 0, 123);
    const id = randomUUIDv7(ms + 10_000_000);
    expect(id).toMatch(UUID_V7);
    expect(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16)).toBe(ms + 10_000_000);
  });

  test("is strictly increasing within one millisecond and across many calls", () => {
    const ms = Date.UTC(2027, 0, 1);
    const ids = Array.from({ length: 5000 }, () => randomUUIDv7(ms));
    for (let i = 1; i < ids.length; i += 1) expect((ids[i] as string) > (ids[i - 1] as string)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("never moves backwards when the clock does", () => {
    const later = randomUUIDv7(Date.UTC(2028, 0, 1));
    const earlier = randomUUIDv7(Date.UTC(2027, 6, 1));
    expect(earlier > later).toBe(true);
  });

  test("matches Bun.randomUUIDv7 in shape", () => {
    expect(Bun.randomUUIDv7()).toMatch(UUID_V7);
    expect(randomUUIDv7()).toMatch(UUID_V7);
  });
});
