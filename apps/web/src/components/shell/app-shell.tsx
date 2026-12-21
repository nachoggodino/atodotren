import { SupportButton, SupportProvider } from "./support";
import type { ReactNode } from "react";
import { OfflineStatus } from "@/components/feedback/offline-status";
import type { Lang } from "@/lib/domain/contracts";
import { getMessages } from "@/lib/i18n";
import { AppHeader } from "./app-header";
import { CreatorCredit } from "./creator-credit";
import { NavigationFeedback } from "./navigation-feedback";
import { RouteScrollManager } from "./route-scroll-manager";

export function AppShell({ lang, children }: { readonly lang: Lang; readonly children: ReactNode }) {
  const messages = getMessages(lang);
  const url = process.env.KOFI_URL?.trim() ?? "https://ko-fi.com/andeninfinito";
  const profile = url && /^https:\/\/ko-fi\.com\/[a-z0-9_-]+\/?$/i.test(url) ? url : null;
  return (
    <div className="flex min-h-dvh flex-col">
      <RouteScrollManager />
      <SupportProvider lang={lang} profile={profile}>
        <NavigationFeedback lang={lang} header={<AppHeader lang={lang} messages={messages} />}>
          {children}
        </NavigationFeedback>
        <footer className="page-shell flex items-center justify-center gap-2 py-6 sm:gap-3">
          <CreatorCredit />
          <SupportButton lang={lang} />
        </footer>
      </SupportProvider>
      <OfflineStatus messages={messages} />
    </div>
  );
}
