"use client";

import * as Ariakit from "@ariakit/react";
import { Clock, MapPin, Radio, TrainFront } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import type { Lang, StationArrivalFilterOptions, StationArrivalFilters, StationUpcomingTrain } from "@/lib/domain/contracts";
import { formatCompactDelay, formatDelay, formatMadridTime } from "@/lib/domain/format";
import { delayStatusLevel } from "@/lib/domain/live-status";
import { lineSurfaceColor, MADRID_LINE_TEXT_COLOR } from "@/lib/domain/network";
import { hasStationArrivalFilters, writeStationArrivalFilters } from "@/lib/domain/station-arrival-filters";
import { remainingStationMinutes } from "@/lib/domain/station-arrivals";
import type { Messages } from "@/messages/types";

function destinationLabel(train: StationUpcomingTrain, lang: Lang, messages: Messages): string {
  const station = train.destination ?? train.direction?.to;
  return station?.name[lang] ?? train.headsign?.[lang] ?? train.direction?.headsign?.[lang] ?? messages.common.unavailable;
}

function ArrivalSourceIndicator({ source, messages }: { readonly source: Exclude<StationUpcomingTrain["arrivalSource"], "unavailable">; readonly messages: Messages }) {
  const sources = {
    reported: { Icon: Radio, label: messages.live.stationReported, description: messages.live.stationReportedDescription },
    observed: { Icon: MapPin, label: messages.live.stationObserved, description: messages.live.stationObservedDescription },
    "train-delay": { Icon: Clock, label: messages.live.stationTrainDelay, description: messages.live.stationTrainDelayDescription },
  };
  const { Icon, label, description } = sources[source];
  return (
    <Ariakit.PopoverProvider placement="top-end">
      <Ariakit.PopoverDisclosure type="button" aria-label={`${messages.live.stationArrivalSource}: ${label}`} className="flex size-9 shrink-0 items-center justify-center rounded-full outline-none hover:bg-black/10 focus-visible:ring-2 focus-visible:ring-current" data-testid="station-arrival-source">
        <Icon aria-hidden="true" className="size-4" />
      </Ariakit.PopoverDisclosure>
      <Ariakit.Popover portal gutter={6} className="z-[80] w-60 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-surface-strong p-3 text-foreground shadow-[var(--shadow-float)] outline-none" data-testid="station-arrival-source-detail">
        <p className="text-sm font-bold">{label}</p>
        <p className="mt-1 text-xs leading-relaxed text-muted">{description}</p>
      </Ariakit.Popover>
    </Ariakit.PopoverProvider>
  );
}

function DetailField({ label, value }: { readonly label: string; readonly value: string }) {
  return <div><dt className="text-[8px] font-bold uppercase tracking-[.1em] text-muted">{label}</dt><dd className="mt-0.5 text-sm font-bold leading-tight">{value}</dd></div>;
}

function StationTrainRow({ train, now, lang, messages }: { readonly train: StationUpcomingTrain; readonly now: number; readonly lang: Lang; readonly messages: Messages }) {
  const station = train.lastStoppedStation;
  const minutes = remainingStationMinutes(train.probableArrivalAt, now);
  const eta = minutes === null ? formatMadridTime(train.scheduledArrivalAt, lang) : `${minutes} min`;
  const destination = destinationLabel(train, lang, messages);
  const delayTone = delayStatusLevel(train.delaySeconds);
  const source = minutes === null ? messages.live.stationPredictionUnavailable : messages.live.arrivalIn + " " + eta;
  const following = train.followingStations;
  const followingNames = following.map((stop) => stop.name[lang]);
  const preview = followingNames.slice(0, 3).join(" · ");
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_2.25rem] items-center rounded-xl pr-2 sm:pr-3" style={{ backgroundColor: lineSurfaceColor(train.line.slug), color: MADRID_LINE_TEXT_COLOR }}>
      <Ariakit.PopoverProvider placement="top">
        <Ariakit.PopoverDisclosure
          aria-label={`${messages.common.line} ${train.line.code}, ${train.id}, ${messages.live.towards} ${destination}, ${source}`}
          className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-xl py-4 pl-4 pr-1 text-left outline-none transition-[filter,transform] duration-100 hover:brightness-95 active:scale-[.99] focus-visible:ring-2 focus-visible:ring-foreground/60 focus-visible:ring-inset sm:pl-5"
          data-testid="station-train-row"
          type="button"
        >
          <span className="min-w-0">
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="shrink-0 rounded border border-current/40 px-1.5 py-0.5 text-xs font-black leading-none" data-testid="station-train-line-code">{train.line.code}</span>
              <strong className="truncate">{destination}</strong>
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[.68rem] font-bold opacity-90">
              {train.delaySeconds !== null && <span className="live-tone inline-flex items-center gap-1.5" data-tone={delayTone}><span aria-hidden="true" className="live-tone-dot size-[.55rem] shrink-0 rounded-full" />{messages.live.delay}: {formatCompactDelay(train.delaySeconds, lang)}</span>}
              {train.platformCode !== null && <span>{messages.live.stationPlatform} {train.platformCode}</span>}
            </span>
            {preview !== "" && <span className="mt-1 block truncate text-xs opacity-85" title={followingNames.join(" · ")}>{preview}{following.length > 3 ? " …" : ""}</span>}
          </span>
          <span className="flex flex-col items-end gap-0.5 text-right">
            <strong className="metric-value whitespace-nowrap text-xl font-black tabular-nums sm:text-2xl">{eta}</strong>
            {minutes === null && <span className="text-[.65rem] font-semibold opacity-85">{messages.live.stationScheduled}</span>}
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
          <p className="mt-2 text-xs text-muted">{source}</p>
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
            <DetailField label={messages.live.nextArrival} value={formatMadridTime(train.scheduledArrivalAt, lang, true)} />
            <DetailField label={messages.live.probableArrival} value={minutes === null ? "—" : formatMadridTime(train.probableArrivalAt, lang, true)} />
            <DetailField label={messages.live.delay} value={formatDelay(train.delaySeconds, lang)} />
            <DetailField label={messages.live.lastObservedStop} value={station?.name[lang] ?? messages.common.unavailable} />
            {train.platformCode !== null && <DetailField label={messages.live.stationPlatform} value={train.platformCode} />}
          </dl>
          <div className="mt-4 border-t border-border pt-3">
            <h3 className="text-xs font-bold uppercase tracking-wide text-muted">{messages.live.stationFollowingStops}</h3>
            {following.length === 0 ? <p className="mt-2 text-sm">{messages.live.stationTerminus}</p> : <p className="mt-2 text-sm leading-relaxed">{followingNames.join(" · ")}</p>}
          </div>
        </Ariakit.Popover>
      </Ariakit.PopoverProvider>
      {minutes !== null && train.arrivalSource !== "unavailable" && <ArrivalSourceIndicator source={train.arrivalSource} messages={messages} />}
    </div>
  );
}

function StationArrivalFilterForm({ options, filters, lang, messages }: { readonly options: StationArrivalFilterOptions; readonly filters: StationArrivalFilters; readonly lang: Lang; readonly messages: Messages }) {
  const pathname = usePathname();
  const router = useRouter();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [lines, setLines] = useState<readonly string[]>(filters.lineSlugs);
  const [stop, setStop] = useState(filters.followingStationId ?? "");
  const selectedLines = options.lines.map((line) => ({ slug: line.slug, code: line.code }));
  for (const slug of lines) if (!selectedLines.some((line) => line.slug === slug)) selectedLines.push({ slug, code: slug.toUpperCase() });
  const choices = [...options.followingStations].sort((a, b) => a.name[lang].localeCompare(b.name[lang], lang));
  const changed = lines.join(",") !== filters.lineSlugs.join(",") || stop !== (filters.followingStationId ?? "");
  const chipClass = "rounded-full border px-3 py-1.5 text-xs font-black transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2";
  return (
    <form className="grid gap-3" onSubmit={(event) => {
      event.preventDefault();
      if (!changed || pending) return;
      const next = new URLSearchParams(params.toString());
      writeStationArrivalFilters(next, { lineSlugs: lines, followingStationId: stop || null });
      startTransition(() => router.push(next.size === 0 ? pathname : `${pathname}?${next}`, { scroll: false }));
    }} aria-busy={pending}>
      <fieldset className="min-w-0">
        <legend className="mb-1.5 text-xs font-semibold text-muted">{messages.live.stationFilterLines}</legend>
        <div className="flex flex-wrap gap-1.5">
          <button type="button" aria-pressed={lines.length === 0} onClick={() => setLines([])} className={`${chipClass} ${lines.length === 0 ? "border-foreground bg-foreground text-background" : "border-border bg-surface-strong text-foreground"}`}>{messages.live.stationAllLines}</button>
          {selectedLines.map((line) => {
            const selected = lines.includes(line.slug);
            const color = lineSurfaceColor(line.slug);
            return <button key={line.slug} type="button" aria-pressed={selected} className={chipClass} style={{ borderColor: color, backgroundColor: selected ? color : undefined, color: selected ? MADRID_LINE_TEXT_COLOR : undefined }} onClick={() => setLines((current) => current.includes(line.slug) ? current.filter((value) => value !== line.slug) : [...current, line.slug].sort())}>{line.code}</button>;
          })}
        </div>
      </fieldset>
      <div className="flex min-w-0 items-end gap-2">
        <label className="grid min-w-0 flex-1 gap-1 text-xs font-semibold text-muted">
          {messages.live.stationFilterStop}
          <select value={stop} onChange={(event) => setStop(event.target.value)} className="w-full min-w-0 rounded-lg border border-border bg-surface-strong px-3 py-2 text-sm text-foreground">
            <option value="">{messages.live.stationAllStops}</option>
            {stop !== "" && !choices.some((station) => station.id === stop) && <option value={stop}>{stop}</option>}
            {choices.map((station) => <option key={station.id} value={station.id}>{station.name[lang]}</option>)}
          </select>
        </label>
        <button type="submit" disabled={!changed || pending} className="shrink-0 rounded-lg bg-foreground px-4 py-2 text-sm font-bold text-background disabled:opacity-40">{messages.history.apply}</button>
      </div>
    </form>
  );
}

export function StationTrainList({ trains, generatedAt, fixtureClock, lang, messages, options, filters, filtersAvailable }: {
  readonly trains: readonly StationUpcomingTrain[];
  readonly generatedAt: string;
  readonly fixtureClock: boolean;
  readonly lang: Lang;
  readonly messages: Messages;
  readonly options: StationArrivalFilterOptions;
  readonly filters: StationArrivalFilters;
  readonly filtersAvailable: boolean;
}) {
  const [clock, setClock] = useState(() => Date.parse(generatedAt));
  useEffect(() => {
    const offset = fixtureClock ? Date.parse(generatedAt) - Date.now() : 0;
    const update = () => setClock(Date.now() + offset);
    const timer = window.setInterval(update, 1000);
    const initial = window.setTimeout(update, 0);
    return () => { window.clearInterval(timer); window.clearTimeout(initial); };
  }, [fixtureClock, generatedAt]);
  const now = Math.max(clock, Date.parse(generatedAt));
  return (
    <div className="mt-4 grid gap-3 px-1 sm:px-2">
      <StationArrivalFilterForm key={JSON.stringify(filters)} filters={filters} options={options} lang={lang} messages={messages} />
      {!filtersAvailable ? <p role="status" className="py-4 text-sm text-muted">{messages.live.stationFiltersUnavailable}</p>
        : trains.length === 0 && <p className="py-4 text-sm text-muted">{hasStationArrivalFilters(filters) ? messages.live.stationFilterEmpty : messages.live.noUpcomingTrains}</p>}
      {trains.map((train) => <StationTrainRow key={`${train.serviceDate}-${train.journeyId}-${train.targetStopSequence}`} now={now} lang={lang} messages={messages} train={train} />)}
    </div>
  );
}
