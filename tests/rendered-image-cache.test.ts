/**
 * Drawn app icons and launch images are drawn once per clinic, file and
 * branding version, and a made-up `?v=` neither draws again nor fills the
 * CDN (docs/security/review-2026-12.md, F-5).
 */
import { describe, it, expect, vi } from "vitest";
import { RenderedImageCache, imageCacheControl } from "@/lib/rendered-image-cache";

describe("the drawn-image cache", () => {
  it("draws once per key and hands back the same image after", async () => {
    const cache = new RenderedImageCache();
    const draw = vi.fn(async () => Buffer.from("png"));
    await cache.get("icon:c1:192.png:1", draw);
    await cache.get("icon:c1:192.png:1", draw);
    expect(draw).toHaveBeenCalledTimes(1);
    // A new branding version is a new key.
    await cache.get("icon:c1:192.png:2", draw);
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it("stays within its byte budget, letting the least recently used go first", async () => {
    const cache = new RenderedImageCache(10);
    const of = (n: number) => async () => Buffer.alloc(n);
    await cache.get("a", of(4));
    await cache.get("b", of(4));
    await cache.get("a", of(4)); // used again: now the most recent
    await cache.get("c", of(4)); // over budget: b goes
    expect(cache.size).toBe(2);
    const redraw = vi.fn(of(4));
    await cache.get("a", redraw);
    expect(redraw).not.toHaveBeenCalled();
    await cache.get("b", redraw);
    expect(redraw).toHaveBeenCalledTimes(1);
  });

  it("never keeps an image bigger than the whole budget", async () => {
    const cache = new RenderedImageCache(10);
    expect((await cache.get("big", async () => Buffer.alloc(11))).length).toBe(11);
    expect(cache.size).toBe(0);
  });
});

describe("what the CDN may keep", () => {
  const url = (q: string) => `https://login.deza.ai/app/riverside/app-icon/192.png${q}`;
  it("keeps the current version, and no version at all (notification icons), for a day", () => {
    expect(imageCacheControl(url("?v=1700000000000"), "1700000000000")).toBe("public, max-age=86400");
    expect(imageCacheControl(url(""), "1700000000000")).toBe("public, max-age=86400");
  });
  it("keeps nothing for any other version", () => {
    expect(imageCacheControl(url("?v=random123"), "1700000000000")).toBe("no-store");
    expect(imageCacheControl(url("?v="), "1700000000000")).toBe("no-store");
  });
});
