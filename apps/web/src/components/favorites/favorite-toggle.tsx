"use client";

import { Star } from "lucide-react";
import { favoriteKey, type Favorite } from "@/lib/domain/favorites";
import type { Messages } from "@/messages/types";
import { changeFavorite, useFavorites } from "./favorites-store";

export function FavoriteToggle({ favorite, messages }: { readonly favorite: Favorite; readonly messages: Messages }) {
  const items = useFavorites();
  const active = items.some((item) => favoriteKey(item) === favoriteKey(favorite));
  const label = `${active ? messages.favorites.remove : messages.favorites.add}: ${favorite.label}`;
  return <button aria-label={label} aria-pressed={active} title={label} type="button" data-testid="favorite-toggle" onClick={() => changeFavorite(favorite)}
    className={`mt-0.5 grid size-11 shrink-0 place-items-center rounded-lg transition-[color,transform,opacity] duration-100 active:scale-90 active:opacity-70 focus-visible:outline-offset-2 ${active ? "text-[var(--landing-highlight)]" : "text-muted hover:text-foreground"}`}>
    <Star aria-hidden="true" className={`size-6 ${active ? "fill-current" : ""}`} />
  </button>;
}
