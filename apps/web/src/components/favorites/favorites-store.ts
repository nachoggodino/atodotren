"use client";

import { useMemo, useSyncExternalStore } from "react";
import { parseFavorites, toggleFavorite, type Favorite } from "@/lib/domain/favorites";

const STORAGE_KEY = "atodotren:favorites:v1";
const CHANGE_EVENT = "atodotren:favorites-change";
const EMPTY = "[]";
let memory = EMPTY;
let volatile = false;

function getSnapshot(): string {
  if (volatile) return memory;
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? EMPTY;
  } catch {
    return memory;
  }
}

function getServerSnapshot(): string {
  return EMPTY;
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

export function changeFavorite(favorite: Favorite): void {
  memory = JSON.stringify(toggleFavorite(parseFavorites(getSnapshot()), favorite));
  try {
    window.localStorage.setItem(STORAGE_KEY, memory);
    volatile = false;
  } catch {
    volatile = true;
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useFavorites(): readonly Favorite[] {
  const raw = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return useMemo(() => parseFavorites(raw), [raw]);
}
