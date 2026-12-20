import { parseStationArrivalFilters } from "@/lib/domain/station-arrival-filters";
import { apiError, apiJson, scenarioFromRequest, withApiErrorBoundary } from "@/lib/server/api";
import { LIVE_CACHE_SECONDS, getLiveStation } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { readonly params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) return apiError("invalid-station-slug", "Invalid request", 400);
  return withApiErrorBoundary("live-station", async () => {
    const filters = parseStationArrivalFilters(new URL(request.url).searchParams);
    const data = await getLiveStation(slug, scenarioFromRequest(request), filters);
    if (data === null) return apiError("station-not-found", "Resource not found", 404);
    if (!data.arrivalFiltersAvailable) return apiError("station-filters-unavailable", "Station filters are temporarily unavailable", 503);
    return apiJson(data, LIVE_CACHE_SECONDS);
  });
}
