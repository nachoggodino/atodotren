"use client";

import * as Ariakit from "@ariakit/react";
import { Info } from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";

const POPOVER_CLASS = "z-[90] w-max max-w-[min(20rem,calc(100vw-1.5rem))] rounded-xl border border-border bg-surface-strong p-3 text-sm font-normal leading-relaxed text-foreground shadow-[var(--shadow-float)] outline-none";

export function InfoHelp({ label, description }: { readonly label: string; readonly description: string }) {
  return <Ariakit.PopoverProvider placement="bottom">
    <Ariakit.PopoverDisclosure aria-label={label} className="inline-flex shrink-0 items-center justify-center rounded-full text-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary" type="button"><Info aria-hidden="true" className="size-3.5" /></Ariakit.PopoverDisclosure>
    <Ariakit.Popover aria-label={label} className={POPOVER_CLASS} gutter={8} portal>{description}</Ariakit.Popover>
  </Ariakit.PopoverProvider>;
}

/** One popover per table, rather than a store and portal for every cell. */
export function TableHelp({ children, label }: { readonly children: ReactNode; readonly label: string }) {
  const store = Ariakit.usePopoverStore({ placement: "top" });
  const [description, setDescription] = useState("");
  function onClick(event: MouseEvent<HTMLDivElement>) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-data-help]");
    if (button === null || !event.currentTarget.contains(button)) return;
    const help = button.dataset.dataHelp;
    if (help === undefined) return;
    setDescription(help);
    store.setAnchorElement(button);
    store.setDisclosureElement(button);
    store.show();
  }
  return <div onClick={onClick}>
    {children}
    <Ariakit.Popover aria-label={label} className={POPOVER_CLASS} gutter={7} portal store={store}>{description}</Ariakit.Popover>
  </div>;
}
