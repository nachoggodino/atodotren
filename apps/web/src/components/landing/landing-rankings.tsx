import { RankingList } from "@/components/history/ranking-list";
import type { Capability, LandingRankings, Lang, RankingItem } from "@/lib/domain/contracts";
import type { Messages } from "@/messages/types";

function capability(items: readonly RankingItem[] | undefined): Capability<readonly RankingItem[]> {
  if (items === undefined) return { status: "unavailable", reason: "not-supported" };
  return items.length === 0 ? { status: "insufficient-sample" } : { status: "available", value: items };
}

export async function LandingRankingsSection({ rankings, lang, messages }: { readonly rankings: Promise<LandingRankings | null>; readonly lang: Lang; readonly messages: Messages }) {
  const data = await rankings;
  return <section className="mt-10" data-testid="landing-rankings">
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="min-w-0">
        <h2 className="mb-3 text-2xl font-black tracking-tight">{messages.landing.worstStations}</h2>
        <RankingList ranking={capability(data?.stations)} lang={lang} messages={messages} entityLabel={messages.common.station} meanLabel={messages.landing.addedDelay} compact addedDelay linkKind="station" helpContext={{ kind: "station", today: true }} />
      </div>
      <div className="min-w-0">
        <h2 className="mb-3 text-2xl font-black tracking-tight">{messages.landing.worstLines}</h2>
        <RankingList ranking={capability(data?.lines)} lang={lang} messages={messages} entityLabel={messages.common.line} meanLabel={messages.landing.meanStopDelay} compact linkKind="line" helpContext={{ kind: "line", today: true }} />
      </div>
    </div>
  </section>;
}
