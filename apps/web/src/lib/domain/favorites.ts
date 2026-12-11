import type { LocalizedSlug } from "./contracts";

export interface Favorite {
  readonly kind: "line" | "station";
  readonly id: string;
  readonly slug: LocalizedSlug;
  readonly label: string;
}

export function favoriteKey(favorite: Favorite): string {
  return `${favorite.kind}:${favorite.id}`;
}

function validSlug(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}_-]+$/u.test(value);
}

function isFavorite(value: unknown): value is Favorite {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Partial<Favorite>;
  return (item.kind === "line" || item.kind === "station") &&
    typeof item.id === "string" && item.id.length > 0 &&
    typeof item.label === "string" && item.label.trim().length > 0 &&
    typeof item.slug === "object" && item.slug !== null &&
    validSlug(item.slug.es) && validSlug(item.slug.en);
}

export function parseFavorites(raw: string): readonly Favorite[] {
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    const unique = new Map<string, Favorite>();
    for (const value of values) {
      if (isFavorite(value)) unique.set(favoriteKey(value), value);
    }
    return [...unique.values()];
  } catch {
    return [];
  }
}

export function toggleFavorite(items: readonly Favorite[], favorite: Favorite): readonly Favorite[] {
  const key = favoriteKey(favorite);
  return items.some((item) => favoriteKey(item) === key)
    ? items.filter((item) => favoriteKey(item) !== key)
    : [...items, favorite];
}
