import { afterEach, expect, it, vi } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import { localizedPageMetadata, sharedLocalizedPath } from "@/lib/seo";

afterEach(() => vi.unstubAllEnvs());

it("publishes absolute discovery and social URLs without deployment configuration", () => {
  vi.stubEnv("WEB_PUBLIC_BASE_URL", undefined);
  const base = "https://www.andeninfinito.es";
  expect(robots().sitemap).toBe(`${base}/sitemap.xml`);
  const metadata = localizedPageMetadata({
    lang: "es", paths: sharedLocalizedPath("/live"), title: "Directo", description: "Cercanías",
  });
  expect(metadata.alternates?.canonical).toBe(`${base}/es/live`);
  expect(metadata.openGraph).toMatchObject({ url: metadata.alternates?.canonical, images: [{ url: `${base}/social-es.png` }] });
  expect(metadata.twitter).toMatchObject({ card: "summary_large_image", images: metadata.openGraph?.images });
});

it("pairs translated station URLs in the sitemap using the configured origin", async () => {
  vi.stubEnv("WEB_DATA_MODE", "fixture");
  vi.stubEnv("WEB_PUBLIC_BASE_URL", "https://example.org");
  const entries = await sitemap();
  const es = "https://example.org/es/live/station/aeropuerto-t4";
  const en = "https://example.org/en/live/station/airport-t4";
  for (const url of [es, en]) {
    expect(entries.find((entry) => entry.url === url)?.alternates?.languages).toEqual({ es, en, "x-default": es });
  }
});
