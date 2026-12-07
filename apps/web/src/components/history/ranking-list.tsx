import { TableHelp } from "@/components/feedback/data-help";
import { DataValue } from "@/components/feedback/data-value";
import { tableExplanation, type TableHelpContext } from "@/lib/domain/table-explanations";
import type { Capability, Lang, RankingItem } from "@/lib/domain/contracts";
import { delayBand, formatCompactDelay, formatPercent } from "@/lib/domain/format";
import { punctualityStatusLevel } from "@/lib/domain/live-status";
import type { Messages } from "@/messages/types";
import { formatHistorySampleCount } from "./history-analysis-copy";

export function RankingList({ ranking, lang, messages, meanLabel, entityLabel, compact = false, addedDelay = false, helpContext, punctualityUnit }: { readonly ranking: Capability<readonly RankingItem[]>; readonly lang: Lang; readonly messages: Messages; readonly meanLabel?: string; readonly entityLabel?: string; readonly compact?: boolean; readonly addedDelay?: boolean; readonly helpContext: TableHelpContext; readonly punctualityUnit?: "stops" | "journeys" }) {
  if (ranking.status === "unavailable") return <p className="border-y border-border py-6 text-sm text-muted">{messages.history.rankingsUnavailable}</p>;
  if (ranking.status === "insufficient-sample" || ranking.value.length === 0) return <p className="border-y border-border py-6 text-sm text-muted">{messages.history.insufficient}</p>;
  return <TableHelp label={messages.common.details}><div className={compact ? "explore-table-frame landing-ranking-frame" : "explore-table-frame"}>
    <table className={compact ? "explore-table explore-ranking-table landing-ranking-table" : "explore-table explore-ranking-table"}>
      <thead><tr>
        <th scope="col">#</th>
        <th scope="col">{entityLabel ?? messages.common.details}</th>
        <th scope="col">{meanLabel ?? messages.common.mean}</th>
        <th scope="col">{messages.common.punctuality}</th>
      </tr></thead>
      <tbody>{ranking.value.map((item, index) => <tr key={item.id}>
        <td className="font-bold tabular-nums text-muted"><DataValue description={tableExplanation(lang, item.label, "rank", index + 1, helpContext)}>{index + 1}</DataValue></td>
        <th scope="row" className="font-bold"><DataValue description={tableExplanation(lang, item.label, "sample", item.sample, helpContext)}>{compact ? <>
          <span>{item.label}</span>{" "}<small className="whitespace-nowrap font-normal text-muted" title={formatHistorySampleCount(item.sample, lang)}><span aria-hidden="true">· {item.sample}</span><span className="sr-only">{formatHistorySampleCount(item.sample, lang)}</span></small>
        </> : <><span className="explore-table-label">{item.label}</span><small className="block font-normal text-muted">{formatHistorySampleCount(item.sample, lang)}</small></>}</DataValue></th>
        <td className="explore-delay-value whitespace-nowrap font-bold tabular-nums" data-band={delayBand(item.meanDelaySeconds)}><DataValue description={tableExplanation(lang, item.label, addedDelay ? "added" : "mean", item.meanDelaySeconds, helpContext)}>{formatCompactDelay(item.meanDelaySeconds, lang)}</DataValue></td>
        <td className="live-tone live-tone-text whitespace-nowrap font-semibold tabular-nums" data-tone={punctualityStatusLevel(item.punctuality)}><DataValue description={tableExplanation(lang, item.label, "punctuality", item.punctuality, punctualityUnit === undefined ? helpContext : { ...helpContext, unit: punctualityUnit })}>{formatPercent(item.punctuality)}</DataValue></td>
      </tr>)}</tbody>
    </table>
  </div></TableHelp>;
}
