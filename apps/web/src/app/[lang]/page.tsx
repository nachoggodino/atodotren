import type { Metadata } from "next";
import { Suspense } from "react";
import { ArrowUpRight } from "lucide-react";
import { NavigationLink } from "@/components/shell/navigation-feedback";
import { notFound } from "next/navigation";
import { HistoryTrend } from "@/components/charts/history-trend";
import { LandingDelayTrend } from "@/components/charts/landing-delay-trend";
import { LandingFavorites } from "@/components/favorites/landing-favorites";
import { LandingActions } from "@/components/landing/landing-actions";
import { LandingMetrics } from "@/components/landing/landing-metrics";
import { LandingRankingsSection } from "@/components/landing/landing-rankings";
import { EntitySearch } from "@/components/search/entity-search";
import type { Lang } from "@/lib/domain/contracts";
import type { HistoryTrendPoint } from "@/lib/domain/history-analysis";
import type { Messages } from "@/messages/types";
import { InfoHelp } from "@/components/feedback/data-help";
import { formatDayDuration } from "@/lib/domain/format";
import { getMessages, isLang } from "@/lib/i18n";
import { localizedPageMetadata, sharedLocalizedPath } from "@/lib/seo";
import { getLandingOverview, getLandingHistoryTrend, getLandingRankings } from "@/lib/server/services";
import { metadataCopy } from "@/messages/metadata";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { readonly params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  if (!isLang(lang)) return {};
  const copy = metadataCopy[lang];
  return localizedPageMetadata({ lang, paths: sharedLocalizedPath(""), title: copy.landingTitle, description: copy.landingDescription });
}

async function LandingHistoryChart({ trend, lang, messages }: { readonly trend: Promise<readonly HistoryTrendPoint[] | null>; readonly lang: Lang; readonly messages: Messages }) {
  const points = await trend;
  return points === null ? <p className="text-sm text-muted">{messages.common.unavailable}</p> : <HistoryTrend points={points} lang={lang} messages={messages} testId="landing-history-chart" adaptiveCancellationAxis />;
}

export default async function LandingPage({ params, searchParams }: { readonly params: Promise<{ lang: string }>; readonly searchParams: Promise<{ scenario?: string }> }) {
  const [{ lang }, query] = await Promise.all([params, searchParams]);
  if (!isLang(lang)) notFound();
  const messages = getMessages(lang);
  const historyTrend = getLandingHistoryTrend(query.scenario).catch(() => {
    console.error("Landing history trend unavailable");
    return null;
  });
  const overview = getLandingOverview(query.scenario);
  const rankings = getLandingRankings(overview, query.scenario).catch(() => {
    console.error("Landing rankings unavailable");
    return null;
  });
  const data = await overview;
  const titleHighlightIndex = messages.landing.title.indexOf(messages.landing.titleHighlight);
  const hasTitleHighlight = titleHighlightIndex >= 0;

  return <div className="page-shell overflow-x-clip pb-6 pt-9 sm:pb-8 sm:pt-14">
    <section className="mx-auto max-w-4xl text-center">
      <blockquote>
        <h1 className="mx-auto w-[84.375%] max-w-4xl text-[27px] font-bold leading-[1.04] tracking-[-.035em] sm:w-[86.111%] sm:text-[31px] lg:w-[89.583%] lg:text-[43px]">“{hasTitleHighlight ? <>{messages.landing.title.slice(0, titleHighlightIndex)}<strong className="font-black text-[var(--landing-highlight)]" data-testid="landing-title-highlight">{messages.landing.titleHighlight}</strong>{messages.landing.title.slice(titleHighlightIndex + messages.landing.titleHighlight.length)}</> : messages.landing.title}”</h1>
      </blockquote>
      <p className="mx-auto mt-4 max-w-2xl text-[.825rem] leading-6 text-muted sm:text-sm">{messages.landing.body}</p>
    </section>

    <LandingMetrics activeDelaySeconds={data.activeDelaySeconds} activeTrains={data.activeTrains} dayPunctuality={data.dayPunctuality} lang={lang} messages={messages} />

    <section className="mt-7 grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-end">
      <EntitySearch lang={lang} messages={messages} />
      <LandingActions lang={lang} messages={messages} />
    </section>

    <section className="mt-10" data-testid="landing-delay-trend">
      <div className="mb-4"><p className="eyebrow flex items-center gap-1.5">{messages.landing.delayTrend}<InfoHelp label={messages.landing.todayDelay} description={messages.landing.todayDelayHelp} /></p><h2 className="mt-1 text-2xl font-black tracking-tight text-[var(--landing-delay)]">{formatDayDuration(data.dayDelaySeconds, lang)}</h2></div>
      <LandingDelayTrend points={data.trend} lang={lang} messages={messages} />
    </section>

    <Suspense fallback={<div className="mt-10 h-48 animate-pulse rounded-xl bg-surface-strong" role="status"><span className="sr-only">{messages.common.loading}</span></div>}>
      <LandingRankingsSection rankings={rankings} lang={lang} messages={messages} />
    </Suspense>

    <section className="mt-10" data-testid="landing-history-trend">
      <h2 className="mb-4 text-2xl font-black tracking-tight">{messages.history.last30Days}</h2>
      <Suspense fallback={<div className="h-[280px] animate-pulse rounded-xl bg-surface-strong" role="status"><span className="sr-only">{messages.common.loading}</span></div>}>
        <LandingHistoryChart trend={historyTrend} lang={lang} messages={messages} />
      </Suspense>
    </section>

    <LandingFavorites lang={lang} messages={messages} />

    <footer className="mt-8 flex justify-center border-t border-border pt-5 text-center text-sm"><NavigationLink data-testid="landing-methodology-link" className="flex items-center gap-1 rounded-md px-1 py-1 font-bold text-foreground transition-[transform,opacity] duration-100 active:scale-[.96] active:opacity-70" href={`/${lang}/methodology`}>{messages.landing.methodology}<ArrowUpRight className="size-4" /></NavigationLink></footer>
  </div>;
}
