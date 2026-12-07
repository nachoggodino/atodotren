import { TableHelp } from "@/components/feedback/data-help";
import { DataValue } from "@/components/feedback/data-value";
import { tableExplanation, type TableHelpContext } from "@/lib/domain/table-explanations";
import type { Capability, HistoryResponse, Lang, SegmentDelayItem, VolumeReliabilityItem } from "@/lib/domain/contracts";
import { delayBand, formatDelay, formatPercent } from "@/lib/domain/format";
import { coverageStatusLevel, punctualityStatusLevel } from "@/lib/domain/live-status";
import type { Messages } from "@/messages/types";
import { RankingList } from "./ranking-list";
import { formatHistorySampleCount } from "./history-analysis-copy";

function CapabilityMessage({ capability, messages }: { readonly capability: Capability<readonly unknown[]>; readonly messages: Messages }) {
  return <p className="border-y border-border py-6 text-sm text-muted">{capability.status === "insufficient-sample" ? messages.history.insufficient : messages.history.rankingsUnavailable}</p>;
}

function SegmentList({ capability, lang, messages }: { readonly capability: Capability<readonly SegmentDelayItem[]>; readonly lang: Lang; readonly messages: Messages }) {
  if (capability.status !== "available") return <CapabilityMessage capability={capability} messages={messages} />;
  return <TableHelp label={messages.common.details}><div className="explore-table-frame"><table className="explore-table"><thead><tr><th scope="col">{messages.common.details}</th><th scope="col">{messages.history.segmentDelay}</th></tr></thead><tbody>{capability.value.map((item) => <tr key={item.id}><th scope="row" className="font-bold"><DataValue description={tableExplanation(lang, item.label, "sample", item.sample, { kind: "segment" })}><span className="explore-table-label">{item.label}</span><small className="explore-table-label font-normal text-muted">{item.direction === 0 ? messages.common.directionA : messages.common.directionB} · {formatHistorySampleCount(item.sample, lang)}</small></DataValue></th><td className="whitespace-nowrap font-bold tabular-nums" style={{ color: item.addedDelaySeconds === null ? "var(--muted)" : item.addedDelaySeconds > 0 ? "var(--danger)" : "var(--success)" }}><DataValue description={tableExplanation(lang, item.label, "added", item.addedDelaySeconds, { kind: "segment" })}>{formatDelay(item.addedDelaySeconds, lang)}</DataValue></td></tr>)}</tbody></table></div></TableHelp>;
}

function VolumeReliability({ capability, lang, messages, unit, helpContext }: { readonly capability: Capability<readonly VolumeReliabilityItem[]>; readonly lang: Lang; readonly messages: Messages; readonly unit: string; readonly helpContext: TableHelpContext }) {
  if (capability.status !== "available") return <CapabilityMessage capability={capability} messages={messages} />;
  return <TableHelp label={messages.common.details}><div className="explore-table-frame"><table className="explore-table"><thead><tr><th scope="col">{messages.history.volumeDetail}</th><th scope="col">{messages.history.scheduledVolume}</th><th scope="col">{messages.common.coverage}</th><th scope="col">{messages.common.punctuality}</th><th scope="col">{messages.common.mean}</th></tr></thead><tbody>{capability.value.map((item) => <tr key={item.id}><th scope="row" className="font-bold"><DataValue description={tableExplanation(lang, item.label, "sample", item.sample, helpContext)}><span className="explore-table-label">{item.label}</span></DataValue></th><td className="tabular-nums"><DataValue description={tableExplanation(lang, item.label, "scheduled", item.scheduled, helpContext)}>{item.scheduled}<small className="block text-muted">{unit}</small></DataValue></td><td className="tabular-nums"><DataValue description={tableExplanation(lang, item.label, "coverage", item.coverage, helpContext)}><span className="live-tone live-tone-text font-semibold" data-tone={coverageStatusLevel(item.coverage)}>{formatPercent(item.coverage)}</span><small className="block text-muted">{formatHistorySampleCount(item.sample, lang)}</small></DataValue></td><td className="live-tone live-tone-text font-semibold tabular-nums" data-tone={punctualityStatusLevel(item.punctuality)}><DataValue description={tableExplanation(lang, item.label, "punctuality", item.punctuality, helpContext)}>{formatPercent(item.punctuality)}</DataValue></td><td className="explore-delay-value whitespace-nowrap font-bold tabular-nums" data-band={delayBand(item.meanDelaySeconds)}><DataValue description={tableExplanation(lang, item.label, "mean", item.meanDelaySeconds, helpContext)}>{formatDelay(item.meanDelaySeconds, lang)}</DataValue></td></tr>)}</tbody></table></div></TableHelp>;
}

export function HistoryInsights({ data, lang, messages }: { readonly data: HistoryResponse; readonly lang: Lang; readonly messages: Messages }) {
  const showStations = data.context.kind !== "station";
  const showSegments = data.context.kind === "line";
  // Unfiltered network line-day aggregates count journeys; hourly and station aggregates count stop calls.
  const volumeUnit = data.context.kind === "network" && data.filters.hour === null && data.filters.direction === null
    ? messages.history.volumeJourneys
    : messages.history.volumeStops;
  return <>
    <section className="mt-12 grid gap-10 border-t border-border pt-8 lg:grid-cols-2">
      {showStations ? <div className="min-w-0"><h2 className="text-2xl font-black">{messages.history.stationRanking}</h2><div className="mt-4"><RankingList ranking={data.insights.stations} lang={lang} messages={messages} helpContext={{ kind: "station" }} /></div></div> : null}
      <div className="min-w-0"><h2 className="text-2xl font-black">{messages.history.worstHours}</h2><div className="mt-4"><RankingList ranking={data.insights.hours} lang={lang} messages={messages} helpContext={{ kind: "hour" }} /></div></div>
      {showSegments ? <div className="min-w-0 lg:col-span-2"><h2 className="text-2xl font-black">{messages.history.segmentDelay}</h2><p className="mt-2 max-w-3xl text-sm text-muted">{messages.history.segmentDelayHelp}</p><div className="mt-4"><SegmentList capability={data.insights.segments} lang={lang} messages={messages} /></div></div> : null}
    </section>
    <section className="mt-12 min-w-0 border-t border-border pt-8">
      <h2 className="text-2xl font-black">{messages.history.volumeReliability}</h2>
      <div className="mt-4"><VolumeReliability capability={data.insights.volumeReliability} lang={lang} messages={messages} unit={volumeUnit} helpContext={{ kind: data.context.kind === "line" ? "station" : "line", unit: volumeUnit === messages.history.volumeJourneys ? "journeys" : "stops" }} /></div>
    </section>
  </>;
}
