"use client";

import { useParams } from "next/navigation";
import { getMessages } from "@/lib/i18n";

export type SkeletonPage = "home" | "methodology";

function LandingSkeleton() {
  return <div aria-hidden="true" className="page-shell overflow-x-clip pb-6 pt-9 sm:pb-8 sm:pt-14">
    <div className="mx-auto max-w-4xl space-y-3">
      <div className="skeleton mx-auto h-8 w-[84%] rounded-lg sm:h-10" />
      <div className="skeleton mx-auto h-8 w-2/3 rounded-lg sm:h-10" />
      <div className="mx-auto mt-5 max-w-2xl space-y-2">
        <div className="skeleton mx-auto h-3 w-[90%] rounded" />
        <div className="skeleton mx-auto h-3 w-3/4 rounded" />
      </div>
    </div>
    <div className="mt-9 grid grid-cols-3 divide-x divide-border overflow-hidden rounded-2xl border border-border bg-surface-strong">
      {Array.from({ length: 3 }, (_, index) => <div key={index} className="flex min-h-[5.75rem] flex-col items-center justify-center gap-3 px-3 sm:min-h-24">
        <div className="skeleton h-3 w-4/5 rounded" />
        <div className="skeleton h-7 w-2/3 rounded-md" />
      </div>)}
    </div>
    <div className="mt-7 grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-end">
      <div><div className="skeleton mb-3 h-3 w-36 rounded" /><div className="skeleton h-[3.2rem] rounded-2xl" /></div>
      <div className="grid grid-cols-2 gap-3"><div className="skeleton h-[3.2rem] rounded-2xl" /><div className="skeleton h-[3.2rem] rounded-2xl" /></div>
    </div>
    <div className="mt-10"><div className="skeleton h-3 w-44 rounded" /><div className="skeleton mt-2 h-7 w-32 rounded" /><div className="skeleton mt-4 h-64 rounded-xl" /></div>
    <div className="mt-10 grid gap-6 lg:grid-cols-2">
      {Array.from({ length: 2 }, (_, index) => <div key={index}><div className="skeleton mb-3 h-6 w-3/4 rounded" /><div className="skeleton h-48 rounded-xl" /></div>)}
    </div>
    <div className="mt-10"><div className="skeleton mb-4 h-6 w-40 rounded" /><div className="skeleton h-[280px] rounded-xl" /></div>
  </div>;
}

function MethodologySkeleton() {
  return <div aria-hidden="true" className="page-shell pb-20 pt-12">
    <div className="skeleton h-3 w-40 rounded" />
    <div className="skeleton mt-3 h-12 w-[90%] max-w-3xl rounded-lg sm:h-[4.5rem]" />
    <div className="mt-6 max-w-3xl space-y-3">
      <div className="skeleton h-5 w-full rounded" />
      <div className="skeleton h-5 w-[94%] rounded" />
      <div className="skeleton h-5 w-3/4 rounded" />
    </div>
    <div className="mt-14 max-w-3xl divide-y divide-border border-y border-border">
      {Array.from({ length: 4 }, (_, index) => <div key={index} className="grid gap-4 py-8 sm:grid-cols-[13rem_1fr]">
        <div className="skeleton h-5 w-3/4 rounded" />
        <div className="space-y-3">
          <div className="skeleton h-4 w-full rounded" />
          <div className="skeleton h-4 w-[95%] rounded" />
          <div className="skeleton h-4 w-full rounded" />
          <div className="skeleton h-4 w-2/3 rounded" />
        </div>
      </div>)}
    </div>
  </div>;
}

export function PageLoadingSkeleton({ page }: { readonly page: SkeletonPage }) {
  const params = useParams<{ lang: string }>();
  const messages = getMessages(params.lang === "en" ? "en" : "es");
  return <div data-testid={`${page}-navigation-skeleton`} role="status">
    <span className="sr-only">{messages.common.loading}</span>
    {page === "home" ? <LandingSkeleton /> : <MethodologySkeleton />}
  </div>;
}
