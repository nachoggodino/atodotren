import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { DelayDistribution } from "@/components/charts/delay-distribution";
import { StationDelayTrend } from "@/components/charts/station-delay-trend";
import { LivePageSummary } from "@/components/live/live-page-summary";
import { StationTrainList } from "@/components/live/station-train-list";
import { parseStationArrivalFilters, writeStationArrivalFilters } from "@/lib/domain/station-arrival-filters";
import { ValidationError } from "@/lib/domain/errors";
import { formatCompactDelay } from "@/lib/domain/format";
import { delayStatusLevel } from "@/lib/domain/live-status";
import { lineSurfaceColor } from "@/lib/domain/network";
import { getMessages, isLang } from "@/lib/i18n";
import { localizedPageMetadata, stationPaths } from "@/lib/seo";
import { getStationCatalog, getLineCatalog, getLiveStation } from "@/lib/server/services";
import { getWebServerConfig } from "@/lib/server/config";
import { contextDescription, metadataCopy } from "@/messages/metadata";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { readonly params: Promise<{ lang: string; slug: string }> }): Promise<Metadata> {
  const { lang, slug } = await params;
  if (!isLang(lang)) return {};
  const copy = metadataCopy[lang];
  const station = (await getStationCatalog()).find((item) => item.slug[lang] === slug);
  if (!station) return {};
  const context = station.name[lang];
  return localizedPageMetadata({ lang, paths: stationPaths("live", station.slug), title: `${context} · ${copy.liveNetworkTitle}`, description: contextDescription(copy.liveStationDescription, context) });
}

export default async function LiveStationPage({ params, searchParams }: { readonly params: Promise<{ lang: string; slug: string }>; readonly searchParams: Promise<{ scenario?: string; lines?: string | string[]; stop?: string | string[] }> }) {
  const [{ lang, slug }, query] = await Promise.all([params, searchParams]);
  if (!isLang(lang)) notFound();
  const messages = getMessages(lang);
  const filterParams = new URLSearchParams();
  for (const key of ["lines", "stop"] as const) {
    const value = query[key];
    for (const item of typeof value === "string" ? [value] : value ?? []) filterParams.append(key, item);
  }
  let filters;
  try { filters = parseStationArrivalFilters(filterParams); }
  catch (error) { if (error instanceof ValidationError) notFound(); throw error; }
  const [data, lines] = await Promise.all([getLiveStation(slug, query.scenario, filters), getLineCatalog(query.scenario)]);
  if (data === null || "code" in data.context) notFound();

  const canonicalSlug = data.context.slug[lang];
  if (slug !== canonicalSlug) {
    const params = new URLSearchParams();
    if (query.scenario !== undefined) params.set("scenario", query.scenario);
    writeStationArrivalFilters(params, filters);
    const suffix = params.size === 0 ? "" : `?${params}`;
    redirect(`/${lang}/live/station/${canonicalSlug}${suffix}`);
  }

  const nextTrain = data.trains[0];
  const meanAddedDelayLabel = `${messages.live.stationMeanAddedDelay} ${data.context.name[lang]}`;
  const meanAddedDelayTone = delayStatusLevel(data.stationInsights.meanAddedDelaySeconds);
  return (
    <div className="page-shell pb-20 pt-7 sm:pt-9">
      <LivePageSummary favorite={{ kind: "station", id: data.context.id, slug: data.context.slug, label: data.context.name.es }} {...(nextTrain === undefined ? {} : { contextColor: lineSurfaceColor(nextTrain.line.slug) })} backLabel={messages.common.back} context="station" lines={lines} meta={data.meta} stats={data.stats} lang={lang} messages={messages} title={messages.nav.live} subtitle={data.context.name[lang]} />
      <section className="mt-10 min-w-0" data-testid="station-mean-added-delay">
        <p className="eyebrow block max-w-full truncate whitespace-nowrap" title={meanAddedDelayLabel}>{meanAddedDelayLabel}</p>
        <p className="live-tone live-tone-text metric-value mt-3 text-5xl font-black" data-tone={meanAddedDelayTone}>{formatCompactDelay(data.stationInsights.meanAddedDelaySeconds, lang)}</p>
      </section>
      <section className="mt-10">
        <h2 className="text-2xl font-black">{messages.live.upcomingTrains}</h2>
        <StationTrainList generatedAt={data.meta.generatedAt} fixtureClock={getWebServerConfig().mode === "fixture"} lang={lang} messages={messages} trains={data.trains} options={data.arrivalFilterOptions} filters={filters} filtersAvailable={data.arrivalFiltersAvailable} />
      </section>
      <section className="mt-12 grid gap-10 border-t border-border pt-8 lg:grid-cols-[1.15fr_.85fr]">
        <div><h2 className="text-2xl font-black">{messages.live.stationDelayTrend}</h2><div className="mt-4"><StationDelayTrend messages={messages} points={data.stationInsights.delayTrend} /></div></div>
        <div><h2 className="text-2xl font-black">{messages.live.todayDistributionTitle}</h2><div className="mt-4"><DelayDistribution messages={messages} values={data.stats.distribution} /></div><p className="mt-2 text-xs text-muted">{messages.live.todayDistributionBody}</p></div>
      </section>
    </div>
  );
}
