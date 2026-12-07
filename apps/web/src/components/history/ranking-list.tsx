import type { Capability, Lang, RankingItem } from "@/lib/domain/contracts";
import { delayBand, formatCompactDelay, formatPercent } from "@/lib/domain/format";
import { punctualityStatusLevel } from "@/lib/domain/live-status";
import type { Messages } from "@/messages/types";
import { formatHistorySampleCount } from "./history-analysis-copy";

export function RankingList({ ranking, lang, messages, meanLabel, entityLabel, showSample = true }: { readonly ranking: Capability<readonly RankingItem[]>; readonly lang: Lang; readonly messages: Messages; readonly meanLabel?: string; readonly entityLabel?: string; readonly showSample?: boolean }) {
  if (ranking.status === "unavailable") return <p className="border-y border-border py-6 text-sm text-muted">{messages.history.rankingsUnavailable}</p>;
  if (ranking.status === "insufficient-sample" || ranking.value.length === 0) return <p className="border-y border-border py-6 text-sm text-muted">{messages.history.insufficient}</p>;
  return <div className="explore-table-frame">
    <table className="explore-table explore-ranking-table">
      <thead><tr>
        <th scope="col">#</th>
        <th scope="col">{entityLabel ?? messages.common.details}</th>
        <th scope="col">{meanLabel ?? messages.common.mean}</th>
        <th scope="col">{messages.common.punctuality}</th>
      </tr></thead>
      <tbody>{ranking.value.map((item, index) => <tr key={item.id}>
        <td className="font-bold tabular-nums text-muted">{index + 1}</td>
        <th scope="row" className="font-bold"><span className="explore-table-label">{item.label}</span>{showSample ? <small className="block font-normal text-muted">{formatHistorySampleCount(item.sample, lang)}</small> : null}</th>
        <td className="explore-delay-value whitespace-nowrap font-bold tabular-nums" data-band={delayBand(item.meanDelaySeconds)}>{formatCompactDelay(item.meanDelaySeconds, lang)}</td>
        <td className="live-tone live-tone-text whitespace-nowrap font-semibold tabular-nums" data-tone={punctualityStatusLevel(item.punctuality)}>{formatPercent(item.punctuality)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}
