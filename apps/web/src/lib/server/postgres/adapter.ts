import "server-only";

import type { PublicDataAdapter } from "../data-adapter";
import type { WebServerConfig } from "../config";
import { createPostgresClient, type PostgresClient } from "./client";
import { createCatalogRepository } from "./catalog-repository";
import { createHistoryAnalysisRepository } from "./history-analysis-repository";
import { createHistoryRepository } from "./history-repository";
import { createJourneyRepository } from "./journey-repository";
import { createLandingRepository } from "./landing-repository";
import { readLandingRankingCandidates } from "./landing-rankings-repository";
import { createLiveRepository } from "./live-repository";
import { createMatrixRepository } from "./matrix-repository";
import { createMetadataRepository } from "./metadata-repository";
import { createStaticVersion } from "./static-version";
import { createTopologyRepository } from "./topology-repository";

export function createPostgresAdapter(config: WebServerConfig, clientOverride?: PostgresClient): PublicDataAdapter {
  const client = clientOverride ?? createPostgresClient(config);
  const version = createStaticVersion(client);
  const catalog = createCatalogRepository(client, version);
  const metadata = createMetadataRepository(client);
  const topology = createTopologyRepository(client, version);
  const live = createLiveRepository(client, catalog, metadata, topology);
  const landing = createLandingRepository(client, live);
  const history = createHistoryRepository(client, catalog, metadata, topology);
  const historyAnalysis = createHistoryAnalysisRepository(client, topology);
  const journey = createJourneyRepository(client, catalog);
  const matrix = createMatrixRepository(client, catalog, metadata, topology);

  return {
    lineCatalog: () => catalog.lines(),
    search: (query) => catalog.search(query),
    landingOverview: () => landing.overview(),
    landingRankingCandidates: (from, to) => readLandingRankingCandidates(client, from, to),
    liveNetwork: () => live.network(),
    liveLine: (slug) => live.line(slug),
    liveStation: (slug) => live.station(slug),
    journey: (serviceDate, journeyId) => journey.get(serviceDate, journeyId),
    historyNetwork: (filters) => history.network(filters),
    historyLine: (slug, filters) => history.line(slug, filters),
    historyStation: (slug, filters) => history.station(slug, filters),
    historyTrend: (context, filters) => historyAnalysis.trend(context, filters),
    historyHeatmap: (request) => historyAnalysis.heatmap(request),
    lineDirections: (slug) => historyAnalysis.lineDirections(slug),
    matrix: (lineSlug, serviceDate) => matrix.get(lineSlug, serviceDate),
    close: () => client.close(),
  };
}
