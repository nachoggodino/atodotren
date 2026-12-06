import type { Capability, HistoryResponse, Lang, SegmentDelayItem, VolumeReliabilityItem } from "@/lib/domain/contracts";
import { delayBand, formatDelay, formatPercent } from "@/lib/domain/format";
import type { Messages } from "@/messages/types";
import { RankingList } from "./ranking-list";
import { formatHistorySampleCount } from "./history-analysis-copy";

function CapabilityMessage({ capability, messages }: { readonly capability: Capability<readonly unknown[]>; readonly messages: Messages }) {
  return <p className="border-y border-border py-6 text-sm text-muted">{capability.status === "insufficient-sample" ? messages.history.insufficient : messages.history.rankingsUnavailable}</p>;
}

function SegmentList({ capability, lang, messages }: { readonly capability: Capability<readonly SegmentDelayItem[]>; readonly lang: Lang; readonly messages: Messages }) {
  if (capability.status !== "available") return <CapabilityMessage capability={capability} messages={messages} />;
  return <div className="explore-table-frame"><table className="explore-table"><thead><tr><th scope="col" className="text-left">{messages.common.details}</th><th scope="col" className="text-right">{messages.history.segmentDelay}</th></tr></thead><tbody>{capability.value.map((item) => <tr key={item.id}><th scope="row" className="text-left font-bold">{item.label}<small className="block font-normal text-muted">{item.direction === 0 ? messages.common.directionA : messages.common.directionB} · {formatHistorySampleCount(item.sample, lang)}</small></th><td className="whitespace-nowrap text-right font-bold tabular-nums" style={{ color: item.addedDelaySeconds === null ? "var(--muted)" : item.addedDelaySeconds > 0 ? "var(--danger)" : "var(--success)" }}>{formatDelay(item.addedDelaySeconds, lang)}</td></tr>)}</tbody></table></div>;
}

function VolumeReliability({ capability, lang, messages }: { readonly capability: Capability<readonly VolumeReliabilityItem[]>; readonly lang: Lang; readonly messages: Messages }) {
  if (capability.status !== "available") return <CapabilityMessage capability={capability} messages={messages} />;
  return <div className="explore-table-frame"><table className="explore-table min-w-[34rem]"><thead><tr><th scope="col" className="text-left">{messages.common.details}</th><th scope="col" className="text-right">{messages.history.scheduledVolume}</th><th scope="col" className="text-right">{messages.common.coverage}</th><th scope="col" className="text-right">{messages.common.punctuality}</th><th scope="col" className="text-right">{messages.common.mean}</th></tr></thead><tbody>{capability.value.map((item) => <tr key={item.id}><th scope="row" className="text-left font-bold">{item.label}</th><td className="text-right tabular-nums">{item.scheduled}</td><td className="text-right tabular-nums text-primary">{formatPercent(item.coverage)}<small className="block text-muted">{formatHistorySampleCount(item.sample, lang)}</small></td><td className="text-right font-semibold tabular-nums text-primary">{formatPercent(item.punctuality)}</td><td className="explore-delay-value whitespace-nowrap text-right font-bold tabular-nums" data-band={delayBand(item.meanDelaySeconds)}>{formatDelay(item.meanDelaySeconds, lang)}</td></tr>)}</tbody></table></div>;
}

export function HistoryInsights({ data, lang, messages }: { readonly data: HistoryResponse; readonly lang: Lang; readonly messages: Messages }) {
  const showStations = data.context.kind !== "station";
  const showSegments = data.context.kind === "line";
  const showVolumePrimary = data.context.kind === "station";
  return <>
    <section className="mt-12 grid gap-10 border-t border-border pt-8 lg:grid-cols-2">
      {showStations ? <div className="min-w-0"><h2 className="text-2xl font-black">{messages.history.stationRanking}</h2><div className="mt-4"><RankingList ranking={data.insights.stations} lang={lang} messages={messages} /></div></div> : null}
      <div className="min-w-0"><h2 className="text-2xl font-black">{messages.history.worstHours}</h2><div className="mt-4"><RankingList ranking={data.insights.hours} lang={lang} messages={messages} /></div></div>
      {showSegments ? <div className="min-w-0 lg:col-span-2"><h2 className="text-2xl font-black">{messages.history.segmentDelay}</h2><p className="mt-2 max-w-3xl text-sm text-muted">{messages.history.segmentDelayHelp}</p><div className="mt-4"><SegmentList capability={data.insights.segments} lang={lang} messages={messages} /></div></div> : null}
      {showVolumePrimary ? <div className="min-w-0"><h2 className="text-2xl font-black">{messages.history.volumeReliability}</h2><p className="mt-2 text-sm text-muted">{messages.history.volumeReliabilityHelp}</p><div className="mt-4"><VolumeReliability capability={data.insights.volumeReliability} lang={lang} messages={messages} /></div></div> : null}
    </section>
    {showVolumePrimary ? null : <details className="mt-12 border-y border-border py-1"><summary className="cursor-pointer py-4 text-lg font-black">{messages.history.secondaryAnalysis}</summary><div className="pb-8 pt-4"><section><h2 className="text-xl font-black">{messages.history.volumeReliability}</h2><p className="mt-2 max-w-3xl text-sm text-muted">{messages.history.volumeReliabilityHelp}</p><div className="mt-4"><VolumeReliability capability={data.insights.volumeReliability} lang={lang} messages={messages} /></div></section></div></details>}
  </>;
}
