"use client";

import * as Ariakit from "@ariakit/react";
import { TrainFront } from "lucide-react";
import { useEffect, useState } from "react";
import type { Lang, StationUpcomingTrain } from "@/lib/domain/contracts";
import { formatCompactDelay, formatDelay, formatMadridTime } from "@/lib/domain/format";
import { delayStatusLevel } from "@/lib/domain/live-status";
import { lineSurfaceColor, MADRID_LINE_TEXT_COLOR } from "@/lib/domain/network";
import { normalizeSearch } from "@/lib/domain/search";
import { remainingStationMinutes } from "@/lib/domain/station-arrivals";
import type { Messages } from "@/messages/types";

function destinationLabel(train: StationUpcomingTrain, lang: Lang, messages: Messages): string {
  const station = train.destination ?? train.direction?.to;
  return station?.name[lang] ?? train.headsign?.[lang] ?? train.direction?.headsign?.[lang] ?? messages.common.unavailable;
}

function sourceLabel(train: StationUpcomingTrain, messages: Messages): string {
  switch (train.arrivalSource) {
    case "reported": return messages.live.stationReported;
    case "stop-delay": return messages.live.stationEstimated;
    case "train-delay": return messages.live.stationEstimated;
    case "schedule": return messages.live.stationScheduled;
    case "unavailable": return messages.live.stationPredictionUnavailable;
  }
}

function DetailField({ label, value }: { readonly label: string; readonly value: string }) {
  return <div><dt className="text-[8px] font-bold uppercase tracking-[.1em] text-muted">{label}</dt><dd className="mt-0.5 text-sm font-bold leading-tight">{value}</dd></div>;
}

function StationTrainRow({ train, now, lang, messages }: { readonly train: StationUpcomingTrain; readonly now: number; readonly lang: Lang; readonly messages: Messages }) {
  const station = train.lastStoppedStation ?? train.currentStation ?? train.previousStation;
  const minutes = remainingStationMinutes(train.probableArrivalAt, now);
  const eta = minutes === null ? "—" : `${minutes} min`;
  const destination = destinationLabel(train, lang, messages);
  const delayTone = delayStatusLevel(train.delaySeconds);
  const source = minutes === null ? messages.live.stationPredictionUnavailable : sourceLabel(train, messages);
  const following = train.followingStations;
  const preview = following.slice(0, 3).map((stop) => stop.name[lang]).join(" · ");
  return (
    <Ariakit.PopoverProvider placement="top">
      <Ariakit.PopoverDisclosure
        aria-label={`${messages.common.line} ${train.line.code}, ${train.id}, ${messages.live.towards} ${destination}, ${minutes === null ? source : messages.live.arrivalIn + " " + eta}, ${source}`}
        className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-xl px-4 py-4 text-left outline-none transition-[filter,transform] duration-100 hover:brightness-95 active:scale-[.99] focus-visible:ring-2 focus-visible:ring-foreground/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:px-5"
        data-testid="station-train-row"
        style={{ backgroundColor: lineSurfaceColor(train.line.slug), color: MADRID_LINE_TEXT_COLOR }}
        type="button"
      >
        <span className="min-w-0">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 rounded border border-current/40 px-1.5 py-0.5 text-xs font-black leading-none" data-testid="station-train-line-code">{train.line.code}</span>
            <strong className="truncate">{destination}</strong>
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[.68rem] font-bold opacity-90">
            {train.delaySeconds !== null && <span className="live-tone inline-flex items-center gap-1.5" data-tone={delayTone}><span aria-hidden="true" className="live-tone-dot size-[.55rem] shrink-0 rounded-full" />{messages.live.delay}: {formatCompactDelay(train.delaySeconds, lang)}</span>}
            {train.platformCode !== null && <span>{messages.live.stationPlatform} {train.platformCode} · {messages.live.stationScheduled}</span>}
          </span>
          {preview !== "" && <span className="mt-1 block truncate text-xs opacity-85" title={following.map((stop) => stop.name[lang]).join(" · ")}>{preview}{following.length > 3 ? " …" : ""}</span>}
        </span>
        <span className="flex flex-col items-end gap-0.5 text-right">
          <strong className="metric-value whitespace-nowrap text-xl font-black tabular-nums sm:text-2xl">{eta}</strong>
          <span className="text-[.65rem] font-semibold opacity-85">{source}</span>
        </span>
      </Ariakit.PopoverDisclosure>
      <Ariakit.Popover className="z-[80] max-h-[75vh] w-[22rem] max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-border bg-surface-strong p-3 shadow-[var(--shadow-float)] outline-none" gutter={7} portal data-testid="station-train-detail">
        <div className="flex min-w-0 items-center gap-2">
          <TrainFront aria-hidden="true" className="size-5 shrink-0" style={{ color: train.line.color }} />
          <div className="flex min-w-0 flex-wrap items-baseline gap-1.5">
            <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-xs font-black">{train.line.code}</span>
            <span className="shrink-0 text-sm font-black">{train.id}</span>
            <span className="text-xs font-semibold text-muted">{messages.live.towards} {destination}</span>
          </div>
        </div>
        <p className="mt-2 text-xs text-muted">{source}{minutes === null ? "" : ` · ${messages.live.arrivalIn} ${eta}`}</p>
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
          <DetailField label={messages.live.nextArrival} value={formatMadridTime(train.scheduledArrivalAt, lang, true)} />
          <DetailField label={messages.live.probableArrival} value={minutes === null ? "—" : formatMadridTime(train.probableArrivalAt, lang, true)} />
          <DetailField label={messages.live.delay} value={formatDelay(train.delaySeconds, lang)} />
          <DetailField label={messages.live.lastObservedStop} value={station?.name[lang] ?? messages.common.unavailable} />
          {train.platformCode !== null && <DetailField label={messages.live.stationPlatform} value={`${train.platformCode} · ${messages.live.stationScheduled}`} />}
        </dl>
        <div className="mt-4 border-t border-border pt-3">
          <h3 className="text-xs font-bold uppercase tracking-wide text-muted">{messages.live.stationFollowingStops}</h3>
          {following.length === 0 ? <p className="mt-2 text-sm">{messages.live.stationTerminus}</p> : <ol className="mt-2 space-y-1.5 text-sm">{following.map((stop, index) => <li key={`${stop.id}-${index}`} className="flex gap-2"><span aria-hidden="true" className="text-muted">·</span>{stop.name[lang]}</li>)}</ol>}
        </div>
      </Ariakit.Popover>
    </Ariakit.PopoverProvider>
  );
}

export function StationTrainList({ trains, generatedAt, fixtureClock, lang, messages }: { readonly trains: readonly StationUpcomingTrain[]; readonly generatedAt: string; readonly fixtureClock: boolean; readonly lang: Lang; readonly messages: Messages }) {
  const [clock, setClock] = useState(() => Date.parse(generatedAt));
  const [filter, setFilter] = useState("");
  useEffect(() => {
    const offset = fixtureClock ? Date.parse(generatedAt) - Date.now() : 0;
    const update = () => setClock(Date.now() + offset);
    const timer = window.setInterval(update, 1000);
    const initial = window.setTimeout(update, 0);
    return () => { window.clearInterval(timer); window.clearTimeout(initial); };
  }, [fixtureClock, generatedAt]);
  const now = Math.max(clock, Date.parse(generatedAt));
  const needle = normalizeSearch(filter);
  const visible = trains.filter((train) => needle === "" || [train.line.code, destinationLabel(train, lang, messages), ...train.followingStations.map((stop) => stop.name[lang])].some((value) => normalizeSearch(value).includes(needle)));
  return (
    <div className="mt-4 grid gap-3 px-1 sm:px-2">
      <label className="grid gap-1 text-xs font-semibold text-muted">
        {messages.live.stationFilter}
        <input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={messages.live.stationFilterPlaceholder} className="w-full rounded-lg border border-border bg-surface-strong px-3 py-2 text-sm text-foreground" />
      </label>
      {visible.length === 0 && <p className="py-4 text-sm text-muted">{messages.live.stationFilterEmpty}</p>}
      {visible.map((train) => <StationTrainRow key={`${train.serviceDate}-${train.journeyId}-${train.targetStopSequence}`} now={now} lang={lang} messages={messages} train={train} />)}
    </div>
  );
}
