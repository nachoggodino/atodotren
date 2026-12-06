import type { LocalizedName } from "./contracts";

export const MADRID_LINE_TEXT_COLOR = "#ffffff" as const;

export const MADRID_LINES = [
  { slug: "c1", code: "C1", color: "#75b6e0", surfaceColor: "#4479a2" },
  { slug: "c2", code: "C2", color: "#00943d", surfaceColor: "#2f7f50" },
  { slug: "c3", code: "C3", color: "#952585", surfaceColor: "#7d2c72" },
  { slug: "c4", code: "C4", color: "#2c2a86", surfaceColor: "#2c2a86" },
  { slug: "c5", code: "C5", color: "#fecb00", surfaceColor: "#926b1c" },
  { slug: "c7", code: "C7", color: "#e5202a", surfaceColor: "#c64845" },
  { slug: "c8", code: "C8", color: "#868584", surfaceColor: "#6e6d6c" },
  { slug: "c9", code: "C9", color: "#915419", surfaceColor: "#6f3f14" },
  { slug: "c10", code: "C10", color: "#bccf00", surfaceColor: "#6b7900" },
] as const;

const MADRID_LINE_COLORS = Object.fromEntries(MADRID_LINES.map(({ slug, color }) => [slug, color])) as Readonly<Record<string, string>>;
const MADRID_LINE_SURFACE_COLORS = Object.fromEntries(MADRID_LINES.map(({ slug, surfaceColor }) => [slug, surfaceColor])) as Readonly<Record<string, string>>;

export const MADRID_NETWORK = {
  slug: "madrid",
  name: { es: "Cercanías Madrid", en: "Madrid Cercanías" } satisfies LocalizedName,
  timeZone: "Europe/Madrid",
  fallbackLineColor: "#59646a",
  fallbackLineSurfaceColor: "#59646a",
  lineTextColor: MADRID_LINE_TEXT_COLOR,
  lines: MADRID_LINES,
  lineColors: MADRID_LINE_COLORS,
  lineSurfaceColors: MADRID_LINE_SURFACE_COLORS,
} as const;

const SECONDARY_LINE_PATTERN = /^(c\d+)[a-z]$/;

export function canonicalLineSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  const parent = SECONDARY_LINE_PATTERN.exec(normalized)?.[1];
  return parent !== undefined && MADRID_LINE_COLORS[parent] !== undefined ? parent : normalized;
}

export function fallbackLineColor(slug: string): string {
  return MADRID_NETWORK.lineColors[canonicalLineSlug(slug)] ?? MADRID_NETWORK.fallbackLineColor;
}

export function lineSurfaceColor(slug: string): string {
  return MADRID_NETWORK.lineSurfaceColors[canonicalLineSlug(slug)] ?? MADRID_NETWORK.fallbackLineSurfaceColor;
}
