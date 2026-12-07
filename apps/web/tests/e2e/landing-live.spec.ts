import { expect, test } from "@playwright/test";

async function openMenu(page: import("@playwright/test").Page) {
  const button = page.getByTestId("menu-toggle");
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(button).toHaveAccessibleName(/Cerrar menú|Close menu/);
}

test("landing search exposes live and explore actions and opens the selected live line", async ({ page }) => {
  await page.goto("/es");
  await expect(page.getByTestId("landing-live-metrics")).toBeVisible();
  await expect(page.getByTestId("landing-delay-trend")).toBeVisible();

  const search = page.getByRole("combobox", { name: "Busca una línea o estación", exact: true });
  await search.fill("C-1");
  const option = page.getByRole("option").filter({ hasText: "C1" }).first();
  await expect(option).toBeVisible();

  const liveAction = page.getByRole("link", { name: /^Ver hoy:/ }).first();
  const exploreAction = page.getByRole("link", { name: /^Explorar:/ }).first();
  await expect(liveAction).toHaveAttribute("href", /\/es\/live\/line\/c1$/);
  await expect(exploreAction).toHaveAttribute("href", /\/es\/explore\/line\/c1$/);

  await liveAction.click();
  await expect(page).toHaveURL(/\/es\/live\/line\/c1/);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.getByTestId("schematic-map")).toBeVisible();
});

test("landing data explanations open from the metric info and ranking values", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Popover interaction needs one Chromium acceptance path.");
  await page.goto("/es");
  await expect(page.getByTestId("landing-metric-today-punctuality")).toContainText("Puntualidad del día");
  await expect(page.getByTestId("landing-metric-today-punctuality")).toContainText(/\d+%/);
  const metric = page.getByTestId("landing-delay-trend");
  await metric.getByRole("button", { name: "Retraso acumulado del día" }).click();
  await expect(page.getByRole("dialog", { name: "Retraso acumulado del día" })).toContainText("último retraso conocido");
  await page.keyboard.press("Escape");
  const ranking = page.getByTestId("landing-rankings").getByRole("table").first();
  const delay = ranking.getByRole("row").nth(1).getByRole("cell").nth(1).getByRole("button");
  await delay.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Detalles" })).toContainText("respecto a la parada anterior");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Detalles" })).toHaveCount(0);
});

test("search clears stale options before resolving the next query", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Search request state only needs one Chromium acceptance path.");
  await page.goto("/es");
  const search = page.getByRole("combobox", { name: "Busca una línea o estación", exact: true });
  await search.fill("C-1");
  await expect(page.getByRole("option").filter({ hasText: "C1" }).first()).toBeVisible();

  await search.fill("Atocha");
  await expect(page.getByRole("option").filter({ hasText: "C1" })).toHaveCount(0);
  await expect(page.getByRole("option").filter({ hasText: "Atocha" }).first()).toBeVisible();
});

test("live context selector exposes line navigation and defaults search results to live", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Context selection behavior needs one Chromium acceptance path.");
  await page.goto("/es/live");

  await page.getByTestId("live-context-title").click();
  const selector = page.getByTestId("live-context-selector");
  await expect(selector).toBeVisible();
  const c1Link = selector.getByRole("link", { name: "Línea C1", exact: true });
  await expect(c1Link).toHaveAttribute("href", "/es/live/line/c1");

  await c1Link.click();
  await expect(page).toHaveURL(/\/es\/live\/line\/c1$/);
  await page.getByTestId("live-context-title").click();

  const search = page.getByRole("combobox", { name: "Busca una línea o estación", exact: true });
  await search.fill("Atocha");
  const station = page.getByRole("option").filter({ hasText: "Atocha" }).first();
  await expect(station).toBeVisible();
  await expect(page.getByRole("link", { name: /^Ver hoy: Atocha/ }).first()).toHaveAttribute("href", /\/es\/live\/station\/atocha$/);
  await expect(page.getByRole("link", { name: /^Explorar: Atocha/ }).first()).toHaveAttribute("href", /\/es\/explore\/station\/atocha$/);

  await station.click();
  await expect(page).toHaveURL(/\/es\/live\/station\/atocha$/);
  await page.getByTestId("live-context-title").click();
  await expect(page.getByTestId("live-context-selector")).toBeVisible();
});

test("live navigation opens destinations at the top", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Scroll restoration does not need duplicate Chromium viewport coverage.");
  await page.goto("/es");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.getByTestId("landing-live-link").click();
  await expect(page).toHaveURL(/\/es\/live$/);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.getByTestId("live-line-grid").locator(":scope > a").first().click();
  await expect(page).toHaveURL(/\/es\/live\/line\/c1$/);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

test("browser back restores the previous page scroll position", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "History scroll restoration only needs one Chromium viewport.");
  await page.goto("/es/live");
  await page.evaluate(() => window.scrollTo(0, Math.min(400, document.documentElement.scrollHeight - window.innerHeight)));
  const previousScroll = await page.evaluate(() => window.scrollY);
  expect(previousScroll).toBeGreaterThan(0);

  await page.getByTestId("live-line-grid").locator(":scope > a").last().click();
  await expect(page).toHaveURL(/\/es\/live\/line\//);
  await page.goBack();
  await expect(page).toHaveURL(/\/es\/live$/);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
});

test("@webkit search keyboard selection opens the live result and header menu restores focus", async ({ page }) => {
  await page.goto("/es");
  const search = page.getByRole("combobox", { name: "Busca una línea o estación", exact: true });
  await search.fill("C-1");
  await expect(search).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('[role="option"][data-active-item]').filter({ hasText: "C1" }).first()).toBeVisible();
  await search.press("Enter");
  await expect(page).toHaveURL(/\/es\/live\/line\/c1/);

  await openMenu(page);
  const toggle = page.getByTestId("menu-toggle");
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
});

test.describe("search network failure", () => {
  test.use({ serviceWorkers: "block" });

  test("search distinguishes API failure from empty results", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "Network failure semantics only need one Chromium viewport.");
    await page.route("**/api/v1/catalog/search?*", async (route) => {
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "temporarily-unavailable" } }) });
    });
    await page.goto("/en");
    await page.getByRole("combobox", { name: "Search a line or station", exact: true }).fill("Atocha");
    await expect(page.getByText("Search is temporarily unavailable. Try again.")).toBeVisible();
    await expect(page.getByText("No matching line or station.")).toHaveCount(0);
  });
});

test("global refresh pause persists and live train detail is keyboard operable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Persistence and keyboard acceptance are covered once in Chromium.");
  await page.goto("/es/live/line/c1");
  await openMenu(page);
  const refresh = page.getByRole("switch", { name: "Actualización automática" });
  await expect(refresh).toHaveAttribute("aria-checked", "true");
  await refresh.click();
  await expect(refresh).toHaveAttribute("aria-checked", "false");
  await page.reload();
  await openMenu(page);
  await expect(page.getByRole("switch", { name: "Actualización automática" })).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");

  const train = page.getByTestId("schematic-map").getByRole("button").first();
  await train.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("train-detail").filter({ visible: true })).toBeVisible();
});
