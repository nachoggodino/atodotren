import type { Capability, Lang, RankingItem } from "@/lib/domain/contracts";
import { delayBand, formatDelay, formatPercent } from "@/lib/domain/format";
import type { Messages } from "@/messages/types";
import { formatHistorySampleCount } from "./history-analysis-copy";

export function RankingList({ ranking, lang, messages }: { readonly ranking: Capability<readonly RankingItem[]>; readonly lang: Lang; readonly messages: Messages }) {
  if (ranking.status === "unavailable") return <p className="border-y border-border py-6 text-sm text-muted">{messages.history.rankingsUnavailable}</p>;
  if (ranking.status === "insufficient-sample" || ranking.value.length === 0) return <p className="border-y border-border py-6 text-sm text-muted">{messages.history.insufficient}</p>;
  return <div className="explore-table-frame">
    <table className="explore-table">
      <thead><tr>
        <th scope="col" className="text-center">#</th>
        <th scope="col" className="text-left">{messages.common.details}</th>
        <th scope="col" className="text-right">{messages.common.mean}</th>
        <th scope="col" className="text-right">{messages.common.punctuality}</th>
      </tr></thead>
      <tbody>{ranking.value.map((item, index) => <tr key={item.id}>
        <td className="text-center font-bold tabular-nums text-muted">{index + 1}</td>
        <th scope="row" className="text-left font-bold">{item.label}<small className="block font-normal text-muted">{formatHistorySampleCount(item.sample, lang)}</small></th>
        <td className="explore-delay-value whitespace-nowrap text-right font-bold tabular-nums" data-band={delayBand(item.meanDelaySeconds)}>{formatDelay(item.meanDelaySeconds, lang)}</td>
        <td className="whitespace-nowrap text-right font-semibold tabular-nums text-primary">{formatPercent(item.punctuality)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}
