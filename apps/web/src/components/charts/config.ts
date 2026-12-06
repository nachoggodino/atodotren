export const CHART_LAYOUT = {
  distributionHeight: 260,
  trendHeight: 280,
  margin: { top: 8, right: 12, bottom: 4, left: -16 },
  distributionMargin: { top: 8, right: 12, bottom: 4, left: -8 },
  distributionYAxisWidth: 48,
} as const;

export const CHART_TOOLTIP_STYLE = {
  background: "var(--surface-strong)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  color: "var(--foreground)",
  fontSize: 12,
  lineHeight: 1.4,
  padding: "6px 9px",
} as const;
