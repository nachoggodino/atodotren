import type { Lang, LocalizedSlug } from "./contracts";

export function entityRoute(entity: { readonly kind: "line" | "station"; readonly slug: LocalizedSlug }, lang: Lang, mode: "live" | "explore"): string {
  const slug = entity.kind === "line" ? entity.slug.es : entity.slug[lang];
  return `/${lang}/${mode}/${entity.kind}/${encodeURIComponent(slug)}`;
}
