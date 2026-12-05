/**
 * Drawn app icons and launch images, kept in memory per server instance.
 *
 * Each one is drawn with sharp, sometimes after fetching the source from
 * storage, by routes that need no sign-in. The CDN caches by the whole URL,
 * so a `?v=` of anyone's choosing got past it and made the server draw again
 * on every request (docs/security/review-2026-12.md, F-5). Keyed by clinic,
 * file and branding version, a repeat costs a lookup, and a changed branding
 * gets a new key. Least recently used goes first, within a byte budget.
 * (tests/rendered-image-cache.test.ts)
 */

const MAX_BYTES = 32 * 1024 * 1024;

export class RenderedImageCache {
  private entries = new Map<string, Buffer>();
  private bytes = 0;

  constructor(private readonly maxBytes = MAX_BYTES) {}

  async get(key: string, draw: () => Promise<Buffer>): Promise<Buffer> {
    const hit = this.entries.get(key);
    if (hit) {
      // Most recently used goes to the back of the line.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const drawn = await draw();
    if (drawn.length <= this.maxBytes) {
      this.entries.set(key, drawn);
      this.bytes += drawn.length;
      for (const [oldest, buffer] of this.entries) {
        if (this.bytes <= this.maxBytes) break;
        this.entries.delete(oldest);
        this.bytes -= buffer.length;
      }
    }
    return drawn;
  }

  get size(): number {
    return this.entries.size;
  }
}

export const renderedImages = new RenderedImageCache();

/**
 * The Cache-Control for a drawn image. A request carrying the clinic's
 * current branding version, or none (notification icons carry none), may be
 * kept by the CDN for a day. Any other `v` is answered with the current
 * image, from the cache above, and not stored: a made-up `v` must neither
 * draw anything nor fill the CDN.
 */
export function imageCacheControl(requestUrl: string, version: string): string {
  const v = new URL(requestUrl).searchParams.get("v");
  return v === null || v === version ? "public, max-age=86400" : "no-store";
}
