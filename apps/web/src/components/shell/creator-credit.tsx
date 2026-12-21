import type { Lang } from "@/lib/domain/contracts";
import { SupportButton } from "./support";
import Image from "next/image";

const CREATOR_HREF = "https://github.com/nachoggodino";

export function CreatorCredit({ lang }: { readonly lang: Lang }) {
  return (
    <footer className="page-shell py-6">
      <div className="mb-4 flex flex-wrap items-center justify-center gap-x-5 gap-y-1 border-t border-border pt-4 text-sm">
        <span className="text-muted">{lang === "es" ? "Proyecto independiente, gratuito y sin anuncios." : "Independent, free and ad-free."}</span>
        <SupportButton lang={lang} />
      </div>
      <a
        aria-label="Credits: created by nachoggodino"
        className="mx-auto flex w-fit max-w-full items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm font-medium leading-tight text-muted transition-colors hover:border-primary hover:text-foreground"
        href={CREATOR_HREF}
        rel="noreferrer"
        target="_blank"
      >
        <Image aria-hidden="true" alt="" className="size-5 shrink-0" height={20} src="/creator-credit-logo.svg" width={20} />
        <span>created by</span>
        <span className="font-semibold text-foreground">nachoggodino</span>
      </a>
    </footer>
  );
}
