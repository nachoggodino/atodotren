import type { DirectionDescriptor, HistoryFilters, HistoryResponse, LandingOverviewResponse, LineRef, LiveContextResponse, LiveNetworkResponse, LiveStationResponse, MatrixResult, RankingItem, SearchResult, StationRef, StationArrivalFilters, TrainDetail } from "@/lib/domain/contracts";
import type { HistoryAnalysisContext, HistoryHeatmapRequest, HistoryHeatmapResponse, HistoryTrendPoint } from "@/lib/domain/history-analysis";

export interface PublicDataAdapter {
  lineCatalog(): Promise<readonly LineRef[]>;
  stationCatalog(): Promise<readonly StationRef[]>;
  search(query: string): Promise<readonly SearchResult[]>;
  landingOverview(): Promise<LandingOverviewResponse>;
  landingStationRankings?(date: string, now?: Date): Promise<readonly RankingItem[]>;
  liveNetwork(): Promise<LiveNetworkResponse>;
  liveLine(slug: string): Promise<LiveContextResponse | null>;
  liveStation(slug: string, now?: Date, filters?: StationArrivalFilters): Promise<LiveStationResponse | null>;
  journey(serviceDate: string, journeyId: string): Promise<TrainDetail | null>;
  historyNetwork(filters: HistoryFilters): Promise<HistoryResponse>;
  historyLine(slug: string, filters: HistoryFilters): Promise<HistoryResponse | null>;
  historyStation(slug: string, filters: HistoryFilters): Promise<HistoryResponse | null>;
  /** Optional until every external/fixture adapter adopts the enriched Explore contract. */
  historyTrend?(context: HistoryAnalysisContext, filters: HistoryFilters): Promise<readonly HistoryTrendPoint[]>;
  historyHeatmap?(request: HistoryHeatmapRequest): Promise<HistoryHeatmapResponse>;
  lineDirections?(slug: string): Promise<readonly DirectionDescriptor[]>;
  matrix(lineSlug: string, serviceDate: string): Promise<MatrixResult>;
  close?(): Promise<void>;
}
