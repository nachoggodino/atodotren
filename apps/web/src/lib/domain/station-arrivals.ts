/** Minutes until the next arrival; elapsed estimates are unknown, not zero. */
export function remainingStationMinutes(arrivalAt: string | null, now: number): number | null {
  if (arrivalAt === null) return null;
  const remaining = Date.parse(arrivalAt) - now;
  return Number.isFinite(remaining) && remaining >= 0 ? Math.ceil(remaining / 60_000) : null;
}
