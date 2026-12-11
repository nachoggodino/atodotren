import { DataMeta } from "@/components/feedback/data-meta";
import type { Lang, LineRef, ResponseMeta, SummaryStats } from "@/lib/domain/contracts";
import type { Favorite } from "@/lib/domain/favorites";
import type { Messages } from "@/messages/types";
import { LiveHeader } from "./live-header";
import { LiveRefresh } from "./live-refresh";
import { LiveStatsBand, type LiveStatsContext } from "./live-stats-band";

export function LivePageSummary({ meta, stats, lang, messages, title, subtitle, backLabel, contextColor, context, lines, favorite }: { readonly meta: ResponseMeta; readonly stats: SummaryStats; readonly lang: Lang; readonly messages: Messages; readonly title: string; readonly subtitle: string; readonly backLabel?: string; readonly contextColor?: string; readonly context: LiveStatsContext; readonly lines: readonly LineRef[]; readonly favorite?: Favorite }) {
  return (
    <>
      <LiveHeader
        {...(backLabel === undefined ? {} : { backLabel })}
        {...(contextColor === undefined ? {} : { contextColor })}
        {...(favorite === undefined ? {} : { favorite })}
        lang={lang}
        messages={messages}
        subtitle={subtitle}
        title={title}
        lines={lines}
      />
      <div className="mt-5"><DataMeta meta={meta} lang={lang} messages={messages} variant="live" /><LiveRefresh messages={messages} /></div>
      <div className="mt-6"><LiveStatsBand stats={stats} lang={lang} messages={messages} context={context} /></div>
    </>
  );
}
