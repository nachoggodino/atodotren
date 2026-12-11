// Render the existing grid rather than recomputing its data, sample thresholds or palette.
const PADDING = 24;
const ROW_HEIGHT = 36;
const GAP = 1;
const FOOTER_HEIGHT = 48;
const MAX_CANVAS_SIDE = 4096;

interface ExportCell {
  readonly text: string;
  readonly background: string;
  readonly color: string;
}

export async function createHeatmapPng(grid: HTMLElement, xCount: number, title: string, metadata: readonly string[], credit: string, filename: string): Promise<File> {
  const columns = xCount + 1;
  const cells: ExportCell[] = Array.from(grid.children, (element) => {
    const style = getComputedStyle(element);
    const textElement = element.firstElementChild ?? element;
    return { text: element.textContent ?? "", background: style.backgroundColor, color: getComputedStyle(textElement).color };
  });
  if (xCount < 1 || cells.length <= columns || cells.length % columns !== 0) throw new Error("Incomplete heatmap");
  const style = getComputedStyle(grid);
  const family = style.fontFamily;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("Canvas unavailable");
  const cellFont = `700 14px ${family}`;
  const titleFont = `800 22px ${family}`;
  const metaFont = `500 14px ${family}`;
  ctx.font = cellFont;
  const widths = Array.from({ length: columns }, () => 76);
  for (const [index, cell] of cells.entries()) {
    const column = index % columns;
    widths[column] = Math.max(widths[column]!, Math.ceil(ctx.measureText(cell.text).width) + 24);
  }
  const offsets = [PADDING];
  for (const width of widths) offsets.push(offsets[offsets.length - 1]! + width + GAP);
  const gridWidth = offsets[offsets.length - 1]! - PADDING - GAP;
  ctx.font = titleFont;
  const titleWidth = ctx.measureText(title).width;
  ctx.font = metaFont;
  // Keep the original sizing rule; the replacement credit fits inside the existing footer.
  const lines = [...metadata, "Andén Infinito"];
  const width = Math.ceil(Math.max(gridWidth, titleWidth, ...lines.map((line) => ctx.measureText(line).width))) + 2 * PADDING;
  const gridTop = PADDING + 34 + metadata.length * 22 + 12;
  const rows = cells.length / columns;
  const gridHeight = rows * (ROW_HEIGHT + GAP) - GAP;
  const height = gridTop + gridHeight + FOOTER_HEIGHT;
  // Bound memory on mobile Safari without cropping any rows or columns.
  const scale = Math.min(2, MAX_CANVAS_SIDE / Math.max(width, height));
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  ctx.scale(scale, scale);
  ctx.fillStyle = cells[0]!.background;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = style.color;
  ctx.textBaseline = "middle";
  ctx.font = titleFont;
  ctx.fillText(title, PADDING, PADDING + 12);
  ctx.font = metaFont;
  metadata.forEach((line, index) => ctx.fillText(line, PADDING, PADDING + 34 + index * 22));
  ctx.fillStyle = style.backgroundColor;
  ctx.fillRect(PADDING, gridTop, gridWidth, gridHeight);
  ctx.font = cellFont;
  ctx.textAlign = "center";
  cells.forEach((cell, index) => {
    const column = index % columns;
    const x = offsets[column]!;
    const y = gridTop + Math.floor(index / columns) * (ROW_HEIGHT + GAP);
    const cellWidth = widths[column]!;
    ctx.fillStyle = cell.background;
    ctx.fillRect(x, y, cellWidth, ROW_HEIGHT);
    ctx.fillStyle = cell.color;
    ctx.fillText(cell.text, x + cellWidth / 2, y + ROW_HEIGHT / 2);
  });
  drawCredit(ctx, credit, family, style.color, width - 2 * PADDING, gridTop + gridHeight);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error("PNG encoding failed")), "image/png");
  });
  return new File([blob], filename, { type: "image/png" });
}

function drawCredit(ctx: CanvasRenderingContext2D, credit: string, family: string, color: string, width: number, top: number): void {
  ctx.textAlign = "left";
  ctx.font = `500 13px ${family}`;
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.86;
  const lines: string[] = [];
  let line = "";
  for (const word of credit.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (line && lines.length < 2 && ctx.measureText(next).width > width) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  const firstLineY = top + FOOTER_HEIGHT / 2 - (lines.length - 1) * 7;
  lines.forEach((text, index) => ctx.fillText(text, PADDING, firstLineY + index * 14, width));
  ctx.globalAlpha = 1;
}

export function canShareHeatmapPng(file: File): boolean {
  return typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
}

export function downloadHeatmapPng(file: File): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  // Give the browser time to consume the URL before releasing it.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
