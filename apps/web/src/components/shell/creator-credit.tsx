import Image from "next/image";

const CREATOR_HREF = "https://github.com/nachoggodino";

export function CreatorCredit() {
  return (
    <a
      aria-label="Credits: created by nachoggodino"
      className="flex h-11 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-1.5 text-xs font-medium text-muted transition-colors hover:border-primary hover:text-foreground min-[360px]:gap-2 min-[360px]:px-3 sm:text-sm"
      href={CREATOR_HREF}
      rel="noreferrer"
      target="_blank"
    >
      <Image aria-hidden="true" alt="" className="size-4 shrink-0 sm:size-5" height={20} src="/creator-credit-logo.svg" width={20} />
      <span className="hidden min-[460px]:inline">created by</span>
      <span className="font-semibold text-foreground">nachoggodino</span>
    </a>
  );
}
