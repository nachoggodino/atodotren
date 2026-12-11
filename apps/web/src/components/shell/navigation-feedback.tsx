"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useContext, useLayoutEffect, useState, useTransition, type ComponentProps, type ReactNode } from "react";
import type { Lang } from "@/lib/domain/contracts";
import { PageLoadingSkeleton, type SkeletonPage } from "./page-loading-skeleton";

type PendingNavigation = { readonly from: string; readonly page: SkeletonPage };
type Navigate = (href: string) => boolean;
const NavigationContext = createContext<Navigate | null>(null);

export function NavigationFeedback({ lang, header, children }: { readonly lang: Lang; readonly header: ReactNode; readonly children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [pending, setPending] = useState<PendingNavigation | null>(null);
  const [isPending, startTransition] = useTransition();
  // Only cover the old route until Next commits the new segment. Its loading.tsx
  // then owns any remaining streaming time. Canceled transitions clear naturally.
  const skeleton = isPending && pending?.from === pathname ? pending.page : null;

  useLayoutEffect(() => {
    if (skeleton !== null) window.scrollTo({ top: 0, behavior: "instant" });
  }, [skeleton]);

  function navigate(href: string): boolean {
    const page = href === `/${lang}` ? "home" : href === `/${lang}/methodology` ? "methodology" : null;
    if (page === null || href === pathname) {
      setPending(null);
      return false;
    }
    setPending({ from: pathname, page });
    startTransition(() => router.push(href));
    return true;
  }

  return <NavigationContext.Provider value={navigate}>
    {header}
    <main className="flex-1">
      <div hidden={skeleton !== null}>{children}</div>
      {skeleton === null ? null : <PageLoadingSkeleton page={skeleton} />}
    </main>
  </NavigationContext.Provider>;
}

type NavigationLinkProps = Omit<ComponentProps<typeof Link>, "href" | "onNavigate"> & { readonly href: string };

/** Keep Link semantics (including new tabs) and intercept only ordinary client navigation. */
export function NavigationLink({ href, ...props }: NavigationLinkProps) {
  const navigate = useContext(NavigationContext);
  return <Link {...props} href={href} onNavigate={(event) => {
    if (navigate?.(href)) event.preventDefault();
  }} />;
}
