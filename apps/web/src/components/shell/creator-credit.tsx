import Image from "next/image";

const CREATOR_HREF = "https://github.com/nachoggodino";

export function CreatorCredit() {
  return (
    <footer className="page-shell pb-6">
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
