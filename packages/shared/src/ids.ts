import { randomUUID } from 'node:crypto';

/**
 * Human-readable, prefixed ids. In a log line full of uuids, `ord_a1b2...` vs
 * `pay_c3d4...` tells you what you are looking at without a schema lookup.
 *
 * Event ids stay raw uuids -- they are pure identity, never read by a human
 * in isolation, and always compared for exact equality by the dedupe table.
 */
export type IdPrefix = 'ord' | 'itm' | 'res' | 'pay' | 'ref' | 'shp' | 'saga' | 'ntf' | 'idem';

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export function newUuid(): string {
  return randomUUID();
}
