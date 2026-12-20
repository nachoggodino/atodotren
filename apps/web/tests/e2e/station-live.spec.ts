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
  const source = page.getByTestId("station-arrival-source").first();
  await source.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("station-arrival-source-detail").filter({ visible: true })).toContainText("Por retraso anterior");
  await expect(detail).not.toBeVisible();
  await page.keyboard.press("Escape");
});

test("station board filters by line and later stops together", async ({ page }) => {
  await page.goto("/es/live/station/atocha");
  const rows = page.getByTestId("station-train-row");
  const line = page.getByRole("button", { name: "C1", exact: true });
  const apply = page.getByRole("button", { name: "Aplicar", exact: true });
  const stop = page.getByRole("combobox", { name: "Parada futura" });
  await expect(rows).toHaveCount(3);
  await line.click();
  await expect(line).toHaveAttribute("aria-pressed", "true");
  await stop.selectOption("mendez-alvaro");
  await expect(rows).toHaveCount(3); // draft does not change results
  await apply.click();
  await expect(page).toHaveURL(/lines=c1.*stop=mendez-alvaro/);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Méndez Álvaro");
  await stop.selectOption("recoletos");
  await apply.click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Recoletos");
  await stop.selectOption("");
  await page.getByRole("button", { name: "Todas", exact: true }).click();
  await apply.click();
  await expect(rows).toHaveCount(3);
});
