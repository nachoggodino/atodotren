"use client";

import { ArrowUpRight, Coffee, Info, X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Lang } from "@/lib/domain/contracts";
import { monthlyGoalCents } from "@/lib/domain/support-goal";

const ShowSupport = createContext<() => void>(() => {});
const goal = monthlyGoalCents / 100;

export function SupportButton({ lang, onOpen }: { lang: Lang; onOpen?: () => void }) {
  const show = useContext(ShowSupport);
  const es = lang === "es";
  return (
    <button type="button" aria-haspopup="dialog"
      className={`flex items-center rounded-lg font-bold hover:bg-muted-soft active:scale-[.97] ${onOpen ? "gap-3 px-3 py-3 text-left text-sm sm:col-span-2" : "h-11 gap-1 border border-border bg-surface px-1.5 text-xs text-primary min-[360px]:gap-2 min-[360px]:px-3 sm:text-sm"}`}
      onClick={() => { onOpen?.(); show(); }}>
      <Coffee aria-hidden className="size-5 shrink-0 text-danger" />
      {es ? "Invítame a un café" : "Buy me a coffee"}
    </button>
  );
}

function Costs({ lang }: { lang: Lang }) {
  const es = lang === "es";
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative flex items-center gap-1">
      <h3 className="font-bold">{es ? "Costes estimados" : "Estimated costs"}</h3>
      <button type="button" aria-label={es ? "Desglose de costes" : "Cost breakdown"}
        aria-describedby={visible ? "cost-details" : undefined}
        className="grid size-10 place-items-center rounded-full text-primary hover:bg-surface"
        onPointerEnter={event => { if (event.pointerType === "mouse") setVisible(true); }}
        onPointerLeave={event => { if (event.pointerType === "mouse") setVisible(false); }}
        onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setVisible(true); }}
        onBlur={() => setVisible(false)}
        onClick={event => setVisible(event.currentTarget.matches(":hover") || !visible)}
        onKeyDown={event => {
          if (event.key === "Escape" && visible) {
            event.preventDefault();
            setVisible(false);
          }
        }}>
        <Info aria-hidden className="size-4" />
      </button>
      {visible && <div id="cost-details" role="tooltip" className="absolute inset-x-0 bottom-full grid gap-2 rounded-xl border border-border bg-surface p-3 text-xs leading-relaxed shadow-lg">
        <p><strong>Vercel Pro</strong> · {es ? "Unos 20 € al mes por alojar la web." : "About €20 a month for web hosting."}</p>
        <p><strong>Neon Launch</strong> · {es ? "Actualmente, entre 8 y 12 € al mes según el volumen de datos almacenados y el uso de la base de datos." : "Currently €8–12 a month depending on storage and database usage."}</p>
      </div>}
    </div>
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
  const es = lang === "es";
  const reached = total !== null && total >= goal;
  const formatted = total?.toLocaleString(lang, { style: "currency", currency: "EUR" });
  return (
    <div className="grid gap-1.5 text-xs">
      <div className="flex items-center justify-between gap-1 font-bold tabular-nums">
        <span>0 €</span>
        <span role="status">{total === null ? (es ? "Objetivo mensual" : "Monthly goal")
          : reached ? (es ? "¡Objetivo alcanzado!" : "Goal reached!")
          : es ? `${formatted} este mes` : `${formatted} this month`}</span>
        <span>{goal} €</span>
      </div>
      <div role="progressbar" aria-label={es ? "Aportaciones del mes" : "Monthly contributions"}
        aria-valuemin={0} aria-valuemax={goal} aria-valuenow={total === null ? undefined : Math.min(goal, total)}
        className="h-2.5 overflow-hidden rounded-full bg-surface">
        {total !== null && <div className="h-full rounded-full bg-primary" style={{ width: Math.min(100, total / goal * 100) + "%" }} />}
      </div>
      {reached && <p className="mt-1 leading-relaxed">{es
        ? "Ya hemos cubierto los gastos de este mes. Si decides donar, tu aportación nos ayudará a cubrir los de los próximos meses. ¡Muchas gracias!"
        : "This month’s costs are covered. If you choose to donate, your contribution will help cover costs in the coming months. Thank you!"}</p>}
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
            <Coffee aria-hidden className="size-5 shrink-0 text-danger" />
            <h2 id="support-title" className="text-lg font-bold">{es ? "Apoya Andén Infinito" : "Support Andén Infinito"}</h2>
            <button type="button" aria-label={es ? "Cerrar" : "Close"} className="ml-auto grid size-11 shrink-0 place-items-center rounded-full hover:bg-muted-soft" onClick={() => dialog.current?.close()}><X aria-hidden className="size-5" /></button>
          </div>
          <p>{es ? "Acumular cada parada de cada tren tiene unos costes operativos que estoy pagando cada mes para mantener Andén Infinito a flote." : "Recording every stop of every train has running costs that I pay each month to keep Andén Infinito afloat."}</p>
          <p>{es ? "Si quieres echar una mano, apoyar el proyecto o simplemente como agradecimiento, puedes hacerlo aquí." : "If you’d like to lend a hand, support the project or simply say thanks, you can do so here."}</p>
          {open && <section className="grid gap-1 rounded-2xl bg-muted-soft px-4 pt-1 pb-4">
            <Costs lang={lang} />
            <MonthlyProgress lang={lang} />
          </section>}
          <p><strong>{es ? "La web siempre será gratuita y sin anuncios." : "The site will always be free and ad-free."}</strong>{" "}
            {es ? "Aportes o no, tendrás acceso a todas las funciones." : "Every feature is available whether you contribute or not."}</p>
          {profile ? <a href={profile} target="_blank" rel="noreferrer" className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-primary px-3 text-center font-bold text-surface hover:underline">
            <Coffee aria-hidden className="size-5 shrink-0" />{es ? "Invítame a un café en Ko-fi" : "Buy me a coffee on Ko-fi"}<ArrowUpRight aria-hidden className="size-4" />
          </a> : <p className="text-center text-muted">{es ? "Pronto podrás colaborar en Ko-fi." : "Ko-fi support is coming soon."}</p>}
        </div>
      </dialog>
    </ShowSupport.Provider>
  );
}
