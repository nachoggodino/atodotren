import { expect, test } from "@playwright/test";

test("station upcoming train detail opens from the keyboard", async ({ page }) => {
  await page.goto("/es/live/station/atocha");

  const train = page.getByTestId("station-train-row").first();
  await expect(train).toBeVisible();
  const code = train.getByTestId("station-train-line-code");
  await expect(code).toHaveText(/^C\d+[A-Za-z]?$/);
  const lineCode = await code.innerText();
  await expect(train).toHaveAccessibleName(new RegExp(`Línea ${lineCode},`));
  await train.focus();
  await page.keyboard.press("Enter");

  const detail = page.getByTestId("station-train-detail").filter({ visible: true });
  await expect(detail).toBeVisible();
  await expect(detail.getByText(lineCode, { exact: true })).toBeVisible();
  await expect(detail).toContainText("Hacia");
  await expect(detail).toContainText("Llegada programada");
  await expect(detail).toContainText("Llegada prevista");
  await expect(detail).toContainText("Última parada");
  await expect(detail).toContainText("Próximas paradas");
  await page.keyboard.press("Escape");
  const filter = page.getByRole("searchbox", { name: "Filtrar próximos trenes" });
  await filter.fill("zz-no-train");
  await expect(page.getByTestId("station-train-row")).toHaveCount(0);
  await filter.fill(lineCode);
  await expect(page.getByTestId("station-train-row").first()).toBeVisible();
});
