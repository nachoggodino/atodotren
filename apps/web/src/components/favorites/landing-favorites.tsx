"use client";

import { BarChart3, MapPin, Radio, TrainFront } from "lucide-react";
import Link from "next/link";
import type { Lang } from "@/lib/domain/contracts";
import { entityRoute } from "@/lib/domain/entity-route";
import { favoriteKey } from "@/lib/domain/favorites";
import type { Messages } from "@/messages/types";
import { useFavorites } from "./favorites-store";

const actionClass = "grid size-11 shrink-0 place-items-center rounded-lg transition-[background-color,transform,opacity] duration-100 active:scale-90 active:opacity-70 focus-visible:outline-offset-1";

export function LandingFavorites({ lang, messages }: { readonly lang: Lang; readonly messages: Messages }) {
  const favorites = useFavorites();
  if (favorites.length === 0) return null;
  return <section className="mt-10" data-testid="landing-favorites" aria-labelledby="favorites-heading">
    <h2 id="favorites-heading" className="mb-3 text-2xl font-black tracking-tight">{messages.favorites.title}</h2>
    <ul className="overflow-hidden rounded-xl border border-border bg-surface-strong">
      {favorites.map((favorite) => {
        const label = favorite.kind === "line" ? `${messages.common.line} ${favorite.label}` : favorite.label;
        const Icon = favorite.kind === "line" ? TrainFront : MapPin;
        return <li key={favoriteKey(favorite)} className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-1.5 last:border-b-0 sm:gap-3">
          <Icon aria-hidden="true" className="size-5 shrink-0 text-primary" />
          <strong className="min-w-0 flex-1 break-words text-sm">{label}</strong>
          <Link prefetch={false} href={entityRoute(favorite, lang, "live")} aria-label={`${messages.landing.liveAction}: ${label}`} title={messages.landing.liveAction} className={`${actionClass} text-[var(--landing-positive)] hover:bg-[color-mix(in_srgb,var(--landing-positive)_10%,transparent)]`}><Radio aria-hidden="true" className="size-5" /></Link>
          <Link prefetch={false} href={entityRoute(favorite, lang, "explore")} aria-label={`${messages.landing.exploreAction}: ${label}`} title={messages.landing.exploreAction} className={`${actionClass} text-[var(--landing-highlight)] hover:bg-[color-mix(in_srgb,var(--landing-highlight)_10%,transparent)]`}><BarChart3 aria-hidden="true" className="size-5" /></Link>
        </li>;
      })}
    </ul>
  </section>;
}
