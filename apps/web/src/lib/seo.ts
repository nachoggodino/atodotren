import type { Metadata } from "next";
import { BRAND } from "./brand/config";
import type { Lang, LocalizedSlug } from "./domain/contracts";

export function publicBaseUrl(): URL {
  const raw = process.env.WEB_PUBLIC_BASE_URL?.trim();
  if (raw && URL.canParse(raw)) {
    const url = new URL(raw);
    if (url.protocol === "https:" || url.protocol === "http:") return new URL(url.origin);
  }
  return new URL("https://www.andeninfinito.es");
}

export function languageUrls(paths: LocalizedSlug, base: URL) {
  const es = new URL(`/es${paths.es}`, base).href;
  return { es, en: new URL(`/en${paths.en}`, base).href, "x-default": es };
}

export function localizedPageMetadata(input: { readonly lang: Lang; readonly paths: LocalizedSlug; readonly title: string; readonly description: string }): Metadata {
  const { lang, paths, title, description } = input;
  const base = publicBaseUrl();
  const languages = languageUrls(paths, base);
  const canonical = languages[lang];
  const images = [{
    url: new URL(`/social-${lang}.png`, base).href,
    width: 1200,
    height: 630,
    type: "image/png",
    alt: lang === "es" ? "Andén Infinito · Retrasos de Cercanías Madrid" : "Andén Infinito · Madrid Cercanías delays",
  }];
  return {
    title: paths[lang] === "" ? { absolute: title } : title,
    description,
    alternates: { canonical, languages },
    openGraph: {
      type: "website",
      siteName: BRAND.name,
      locale: lang === "es" ? "es_ES" : "en_GB",
      url: canonical,
      title,
      description,
      images,
    },
    twitter: { card: "summary_large_image", title, description, images },
  };
}

export function sharedLocalizedPath(path: string): LocalizedSlug {
  return { es: path, en: path };
}

export function stationPaths(section: "live" | "explore", slug: LocalizedSlug): LocalizedSlug {
  return { es: `/${section}/station/${slug.es}`, en: `/${section}/station/${slug.en}` };
}
