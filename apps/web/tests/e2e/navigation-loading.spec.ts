import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const cases = [
  { name: "menu home", source: "/es/live", destination: "/es", page: "home", menuLabel: "Inicio", trigger: null },
  { name: "brand symbol", source: "/es/live", destination: "/es", page: "home", menuLabel: null, trigger: "home-symbol" },
  { name: "brand wordmark", source: "/es/live", destination: "/es", page: "home", menuLabel: null, trigger: "home-wordmark" },
  { name: "menu methodology", source: "/es/live", destination: "/es/methodology", page: "methodology", menuLabel: "Metodología", trigger: null },
  { name: "landing methodology link", source: "/es", destination: "/es/methodology", page: "methodology", menuLabel: null, trigger: "landing-methodology-link" },
] as const;

for (const item of cases) {
  test(`${item.name} shows destination skeleton before a delayed response`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "Delayed RSC acceptance needs one Chromium path per trigger.");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Hold even prefetched responses, so the skeleton must not depend on a warm route cache.
    await page.route((url) => url.pathname === item.destination || url.pathname === `${item.destination}.rsc`, async (route) => {
      await gate;
      await route.continue();
    });

    try {
      await page.goto(item.source);
      if (item.menuLabel !== null) {
        await page.getByTestId("menu-toggle").click();
        await page.locator("header nav").getByRole("link", { name: item.menuLabel, exact: true }).click();
        await expect(page.getByTestId("menu-toggle")).toHaveAttribute("aria-expanded", "false");
      } else {
        await page.getByTestId(item.trigger).click();
      }
      const skeleton = page.getByTestId(`${item.page}-navigation-skeleton`);
      await expect(skeleton).toBeVisible();
      await expect(page.locator("main h1")).not.toBeVisible();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      release();
    }

    await expect(page).toHaveURL(item.destination);
    await expect(page.getByTestId(`${item.page}-navigation-skeleton`)).toHaveCount(0);
    if (item.page === "home") await expect(page.getByTestId("landing-live-metrics")).toBeVisible();
    else await expect(page.getByRole("heading", { name: "Qué es lo que medimos" })).toBeVisible();
  });
}
