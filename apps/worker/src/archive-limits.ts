// External ZIPs never enter the tar staging budget. Keep verify-raw.py in sync.
export const MAX_MEMBER_BYTES = 64 * 1024 * 1024;
export const MAX_STATIC_BYTES = 256 * 1024 * 1024;
export const MAX_METADATA_BYTES = 4096;

export function payloadLimit(source: unknown, outcome: unknown): number {
  return source === 'gtfs-static' && outcome === 'success' ? MAX_STATIC_BYTES : MAX_MEMBER_BYTES;
}
