import type { ReactNode } from "react";
import { OfflineStatus } from "@/components/feedback/offline-status";
import type { Lang } from "@/lib/domain/contracts";
import { getMessages } from "@/lib/i18n";
import { AppHeader } from "./app-header";
import { CreatorCredit } from "./creator-credit";
import { RouteScrollManager } from "./route-scroll-manager";

export function AppShell({ lang, children }: { readonly lang: Lang; readonly children: ReactNode }) {
  const messages = getMessages(lang);
  return <div className="flex min-h-dvh flex-col"><RouteScrollManager /><AppHeader lang={lang} messages={messages} /><main className="flex-1">{children}</main><CreatorCredit /><OfflineStatus messages={messages} /></div>;
}
