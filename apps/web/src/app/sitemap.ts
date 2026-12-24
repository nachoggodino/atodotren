import type { MetadataRoute } from "next";
import { LANGUAGES } from "@/lib/i18n";
import { languageUrls, publicBaseUrl, sharedLocalizedPath, stationPaths } from "@/lib/seo";
import { getLineCatalog, getStationCatalog } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = publicBaseUrl();
  const [lines, stations] = await Promise.all([getLineCatalog(), getStationCatalog()]);
  const paths = ["", "/live", "/explore", "/methodology"].map(sharedLocalizedPath);
  for (const section of ["live", "explore"] as const) {
    for (const line of lines) paths.push(sharedLocalizedPath(`/${section}/line/${line.slug}`));
    for (const station of stations) paths.push(stationPaths(section, station.slug));
  }
  return paths.flatMap((path) => {
    const languages = languageUrls(path, base);
    return LANGUAGES.map((lang) => ({ url: languages[lang], alternates: { languages } }));
  });
}
