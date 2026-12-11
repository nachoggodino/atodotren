import { expect, test } from "@playwright/test";

test("Explore trend switches metrics locally without changing the page filters", async ({ page }) => {
  await page.goto("/es/explore?from=2026-08-18&to=2026-08-24");
  const originalUrl = page.url();
  const trend = page.getByTestId("explore-trend");
  const mean = trend.getByRole("radio", { name: "Media", exact: true });
  const punctuality = trend.getByRole("radio", { name: "Puntualidad", exact: true });
  const median = trend.getByRole("radio", { name: "Mediana", exact: true });
  const cancellations = trend.getByRole("radio", { name: "Cancelaciones", exact: true });
  await expect(trend.getByRole("radio")).toHaveCount(4);

  await expect(mean).toHaveAttribute("aria-checked", "true");
  await punctuality.click();
  await expect(punctuality).toHaveAttribute("aria-checked", "true");
  await expect(mean).toHaveAttribute("aria-checked", "false");
  await median.click();
  await expect(median).toHaveAttribute("aria-checked", "true");
  await cancellations.click();
  await expect(cancellations).toHaveAttribute("aria-checked", "true");
  expect(page.url()).toBe(originalUrl);
});

test("Explore heatmaps lazy-load and only refetch when their data scope changes", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "The heatmap interaction contract only needs one Chromium acceptance path.");
  let heatmapRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/history/heatmap") heatmapRequests += 1;
  });

  await page.goto("/es/explore?from=2026-08-18&to=2026-08-24");
  const section = page.getByTestId("explore-heatmaps");
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByTestId("explore-heatmap-grid")).toBeVisible();
  await expect.poll(() => heatmapRequests).toBe(1);

  const customize = section.getByRole("button", { name: "Personalizar", exact: true });
  await customize.click();
  let popover = page.getByRole("heading", { name: "Personalizar heatmap", exact: true }).locator("..");
  await popover.getByRole("radio", { name: "Puntualidad", exact: true }).click();
  await popover.getByRole("radio", { name: "50", exact: true }).click();
  await popover.getByRole("button", { name: "Aplicar", exact: true }).click();
  await expect(section).toContainText("Hora × día · Puntualidad");
  await expect.poll(() => heatmapRequests).toBe(1);

  await customize.click();
  popover = page.getByRole("heading", { name: "Personalizar heatmap", exact: true }).locator("..");
  await popover.getByRole("radio", { name: "Estación × hora", exact: true }).click();
  await expect(popover.getByRole("radio", { name: "C1", exact: true })).toBeVisible();
  await popover.getByRole("radio", { name: "C1", exact: true }).click();
  await popover.getByRole("button", { name: "Aplicar", exact: true }).click();
  await expect(section.getByTestId("explore-heatmap-grid")).toBeVisible();
  await expect(section).toContainText("Estación × hora · Puntualidad");
  await expect.poll(() => heatmapRequests).toBe(2);
});

test("Explore shares a real PNG file through the native API", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "File sharing is exercised through the browser API in one Chromium project.");
  await page.addInitScript(() => {
    const footerText: string[] = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (maxWidth === undefined) {
        fillText.call(this, text, x, y);
      } else {
        footerText.push(text);
        fillText.call(this, text, x, y, maxWidth);
      }
    };
    Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
    Object.defineProperty(navigator, "share", { configurable: true, value: async (data: ShareData) => {
      const file = data.files?.[0];
      if (!file) throw new Error("Missing shared file");
      const bitmap = await createImageBitmap(file);
      document.body.dataset.sharedHeatmap = `${file.type}:${bitmap.width > 0 && bitmap.height > 0}:${file.name}`;
      document.body.dataset.sharedHeatmapCredit = footerText.join(" ");
      bitmap.close();
    } });
  });
  await page.goto("/es/explore?from=2026-08-18&to=2026-08-24");
  const section = page.getByTestId("explore-heatmaps");
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByTestId("explore-heatmap-grid")).toBeVisible();
  await section.getByRole("button", { name: "Compartir heatmap", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-shared-heatmap", "image/png:true:anden-infinito-hour-weekday-mean-delay-2026-08-18-2026-08-24.png");
  await expect(page.locator("body")).toHaveAttribute("data-shared-heatmap-credit", "Andén Infinito · Datos simulados de demostración.");
  await expect(section.getByRole("button", { name: "Compartir heatmap", exact: true })).toBeEnabled();
  await expect(section.getByRole("button", { name: "Descargar PNG", exact: true })).toHaveCount(0);
});

test("Explore downloads directly from the share icon when native file sharing is unavailable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "Unsupported Web Share API is simulated in one Chromium project.");
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "canShare", { configurable: true, value: () => false });
  });
  await page.goto("/es/explore?from=2026-08-18&to=2026-08-24");
  const section = page.getByTestId("explore-heatmaps");
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByTestId("explore-heatmap-grid")).toBeVisible();
  const download = page.waitForEvent("download");
  await section.getByRole("button", { name: "Compartir heatmap", exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/\.png$/);
});
