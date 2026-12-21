"use client";

import { ArrowUpRight, Coffee, Heart, X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Lang } from "@/lib/domain/contracts";

const ShowSupport = createContext<() => void>(() => {});
const budget = { vercel: 20, neon: 10 };
const goal = budget.vercel + budget.neon;

export function SupportButton({ lang, compact, onOpen }: { lang: Lang; compact?: boolean; onOpen?: () => void }) {
  const show = useContext(ShowSupport);
  const label = lang === "es" ? "Apoyar" : "Support";
  return (
    <button type="button" aria-label={label} aria-haspopup="dialog"
      className={`flex h-11 items-center justify-center gap-2 rounded-xl px-3 text-sm font-bold text-primary hover:bg-muted-soft ${compact ? "ml-auto" : ""}`}
      onClick={() => { onOpen?.(); show(); }}>
      <Heart aria-hidden className="size-5" />
      <span className={compact ? "hidden sm:inline" : ""}>{label}</span>
    </button>
  );
}

function MonthlyProgress({ lang }: { lang: Lang }) {
  const [total, setTotal] = useState<number | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/support", { signal: controller.signal })
      .then(async response => response.ok ? response.json() : null)
      .then(data => {
        if (Number.isSafeInteger(data?.cents) && data.cents >= 0) setTotal(data.cents / 100);
      })
      .catch(() => { /* Keep the estimated budget available offline. */ });
    return () => controller.abort();
  }, []);
  if (total === null) return null;
  const es = lang === "es";
  const formatted = total.toLocaleString(lang, { style: "currency", currency: "EUR" });
  return (
    <div role="status" className="grid gap-2 border-t border-border pt-3 text-xs">
      <div className="h-2 overflow-hidden rounded-full bg-surface">
        <div className="h-full rounded-full bg-primary" style={{ width: Math.min(100, total / goal * 100) + "%" }} />
      </div>
      <p>{es ? `${formatted} este mes, antes de comisiones.` : `${formatted} this month before fees.`}</p>
      {total >= goal && <strong>{es ? "¡Objetivo alcanzado! Gracias por ayudarnos." : "Goal reached! Thanks for your support."}</strong>}
    </div>
  );
}

export function SupportProvider({ lang, profile, children }: { lang: Lang; profile: string | null; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [manual, setManual] = useState(false);
  const linked = useSearchParams().has("apoyar");
  const open = linked || manual;
  const es = lang === "es";
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  function close() {
    setManual(false);
    const url = new URL(location.href);
    if (linked) {
      url.searchParams.delete("apoyar");
      window.history.replaceState(null, "", url);
    }
  }
  return (
    <ShowSupport.Provider value={() => setManual(true)}>
      {children}
      <dialog ref={dialog} onClose={close}
        aria-labelledby="support-title" className="m-auto max-h-[90dvh] w-[min(29rem,92vw)] overflow-y-auto rounded-3xl bg-surface p-0 text-foreground shadow-xl backdrop:bg-black/50"
        onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
        <div className="grid gap-4 p-5 text-sm leading-relaxed sm:p-6">
          <div className="flex items-center gap-2">
            <Heart aria-hidden className="size-5 shrink-0 text-primary" />
            <h2 id="support-title" className="text-lg font-bold">{es ? "Apoya Andén Infinito" : "Support Andén Infinito"}</h2>
            <button type="button" aria-label={es ? "Cerrar" : "Close"} className="ml-auto grid size-11 shrink-0 place-items-center rounded-full hover:bg-muted-soft" onClick={() => dialog.current?.close()}><X aria-hidden className="size-5" /></button>
          </div>
          <p>{es ? "Guardamos los datos de Cercanías para que los retrasos no se olviden al llegar a destino. Si quieres echar una mano o dar las gracias, puedes ayudarnos a cubrir estos gastos." : "We keep a record of Cercanías delays long after the trains arrive. If you’d like to help or say thanks, you can contribute to our running costs."}</p>
          <section className="grid gap-2 rounded-2xl bg-muted-soft p-4">
            <h3 className="flex items-center justify-between font-bold">{es ? "Objetivo mensual" : "Monthly goal"}<span className="text-xl">{goal} €</span></h3>
            <p className="text-xs text-muted">{es ? "Gastos estimados" : "Estimated costs"}</p>
            <p className="flex justify-between gap-2">Vercel Pro · {es ? "Web" : "Web hosting"}<strong className="whitespace-nowrap">{budget.vercel} €</strong></p>
            <p className="flex justify-between gap-2">Neon · {es ? "Base de datos" : "Database"}<strong className="whitespace-nowrap">{budget.neon} €</strong></p>
            {open && profile && <MonthlyProgress lang={lang} />}
          </section>
          <p><strong>{es ? "La web siempre será gratuita y sin anuncios." : "The site will always be free and ad-free."}</strong>{" "}
            {es ? "Aportes o no, tendrás acceso a todas las funciones." : "Every feature is available whether you contribute or not."}</p>
          {profile ? <a href={profile} target="_blank" rel="noreferrer" className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-primary px-3 text-center font-bold text-surface hover:underline">
            <Coffee aria-hidden className="size-5 shrink-0" />{es ? "Invítanos a un café en Ko-fi" : "Buy us a coffee on Ko-fi"}<ArrowUpRight aria-hidden className="size-4" />
          </a> : <p className="text-center text-muted">{es ? "Pronto podrás colaborar en Ko-fi." : "Ko-fi support is coming soon."}</p>}
        </div>
      </dialog>
    </ShowSupport.Provider>
  );
}
