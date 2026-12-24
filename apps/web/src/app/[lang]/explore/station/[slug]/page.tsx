import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { HistoryFiltersForm } from "@/components/history/history-filters";
import { HistoryLayout } from "@/components/history/history-layout";
import { InvalidHistoryFilters } from "@/components/history/invalid-filters";
import { historyFiltersToSearchParams, tryHistoryFiltersFromPage, type PageSearchParams } from "@/lib/domain/page-params";
import { getMessages, isLang } from "@/lib/i18n";
import { localizedPageMetadata, stationPaths } from "@/lib/seo";
import { getStationCatalog, getLineCatalog, getHistoryStation, getHistoryTrend } from "@/lib/server/services";
import { contextDescription, metadataCopy } from "@/messages/metadata";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { readonly params: Promise<{ lang: string; slug: string }> }): Promise<Metadata> {
  const { lang, slug } = await params;
  if (!isLang(lang)) return {};
  const copy = metadataCopy[lang];
  const station = (await getStationCatalog()).find((item) => item.slug[lang] === slug);
  if (!station) return {};
  const context = station.name[lang];
  return localizedPageMetadata({ lang, paths: stationPaths("explore", station.slug), title: `${context} · ${copy.historyNetworkTitle}`, description: contextDescription(copy.historyStationDescription, context) });
}

export default async function ExploreStationPage({ params, searchParams }: { readonly params: Promise<{ lang: string; slug: string }>; readonly searchParams: Promise<PageSearchParams> }) {
  const [{ lang, slug }, query] = await Promise.all([params, searchParams]);
  if (!isLang(lang)) notFound();
  const messages = getMessages(lang);
  const parsed = tryHistoryFiltersFromPage(query);
  if (!parsed.ok) return <InvalidHistoryFilters messages={messages} />;
  const scenario = typeof query.scenario === "string" ? query.scenario : undefined;
  const [data, lines] = await Promise.all([getHistoryStation(slug, parsed.filters, scenario), getLineCatalog(scenario)]);
  if (data === null) notFound();

  const canonicalSlug = data.context.slug?.[lang];
  if (canonicalSlug !== undefined && slug !== canonicalSlug) redirect(`/${lang}/explore/station/${canonicalSlug}?${historyFiltersToSearchParams(parsed.filters, scenario)}`);

  const trend = await getHistoryTrend({ kind: "station", key: data.context.id }, parsed.filters, scenario);
  const filterKey = historyFiltersToSearchParams(parsed.filters, scenario).toString();
  return <HistoryLayout
    data={data}
    lines={lines}
    trend={trend}
    lang={lang}
    messages={messages}
    filterForm={<HistoryFiltersForm key={filterKey} filters={parsed.filters} messages={messages} />}
    {...(scenario === undefined ? {} : { scenario })}
  />;
}
