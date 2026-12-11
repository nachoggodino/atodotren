import { afterEach, describe, expect, it, vi } from "vitest";
import { createHeatmapPng } from "@/components/history/heatmap-export";
import { heatmapExportCredit } from "@/components/history/history-analysis-copy";

describe("heatmap PNG attribution", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["es", "en"] as const)("fits the %s credit in the original footer of a narrow heatmap", async (lang) => {
    const mock = mockCanvas();
    const credit = heatmapExportCredit(lang, "renfe");

    await createHeatmapPng(mock.grid, 1, "A", [], "Andén Infinito", "heatmap.png");
    const previousSize = [mock.canvas.width, mock.canvas.height];
    mock.fillText.mockClear();

    const file = await createHeatmapPng(mock.grid, 1, "A", [], credit, "heatmap.png");
    const creditLines = mock.fillText.mock.calls.filter(([, , , width]) => width !== undefined);
    expect([mock.canvas.width, mock.canvas.height]).toEqual(previousSize);
    expect(file.type).toBe("image/png");
    expect(creditLines.map(([text]) => text).join(" ")).toBe(credit);
    expect(credit).toContain("Renfe Cercanías");
    expect(creditLines).toHaveLength(3);
    for (const [, x, y, width] of creditLines) {
      expect(x).toBe(24);
      expect(width).toBe(153);
      expect(y).toBeGreaterThan(143);
      expect(y).toBeLessThan(191);
    }
  });

  it.each(["es", "en"] as const)("does not attribute %s demo data to Renfe", (lang) => {
    const demoCredit = heatmapExportCredit(lang, "fixture");
    expect(demoCredit).toMatch(/simulad|simulated/i);
    expect(demoCredit).not.toContain("Renfe");
    expect(heatmapExportCredit(lang, undefined)).not.toContain("Renfe");
  });

});

function mockCanvas() {
  const fillText = vi.fn<(text: string, x: number, y: number, maxWidth?: number) => void>();
  const context = {
    fillText,
    fillRect: vi.fn(),
    measureText: (text: string) => ({ width: text.length * 7 }),
    scale: vi.fn(),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => context,
    toBlob: (callback: BlobCallback) => callback(new Blob(["mock PNG"], { type: "image/png" })),
  };
  const grid = {
    children: ["", "X", "Y", "1"].map((textContent) => ({ textContent, firstElementChild: null })),
  } as unknown as HTMLElement;
  vi.stubGlobal("document", { createElement: () => canvas });
  vi.stubGlobal("getComputedStyle", () => ({
    backgroundColor: "#fff",
    color: "#3A1B22",
    fontFamily: "sans-serif",
  }));
  return { canvas, fillText, grid };
}
