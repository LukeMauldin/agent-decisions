/**
 * An RFC 9562 UUID version 7: a 48-bit Unix millisecond timestamp, then
 * random bits. Within one millisecond a 12-bit counter in `rand_a` keeps IDs
 * from one process strictly increasing (RFC 9562 §6.2, method 1); if the
 * counter overflows, the timestamp advances by one millisecond.
 */
export declare function randomUUIDv7(now?: number): string;
