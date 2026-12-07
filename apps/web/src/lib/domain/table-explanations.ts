import type { Lang, MatrixCell } from "./contracts";
import { formatCompactDelay, formatMadridTime, formatPercent } from "./format";
import { matrixCellPresentation } from "./matrix-presentation";

export type TableMetric = "mean" | "added" | "punctuality" | "coverage" | "scheduled" | "sample" | "rank";

export function tableExplanation(lang: Lang, label: string, metric: TableMetric, value: number | null, today = false, unit?: string): string {
  const es = lang === "es";
  if (value === null) return es ? `${label}: no hay evidencia suficiente para calcular este dato.` : `${label}: there is not enough evidence to calculate this value.`;
  const period = es ? (today ? "hoy" : "en el periodo seleccionado") : (today ? "today" : "in the selected period");
  switch (metric) {
    case "added": {
      const duration = formatCompactDelay(Math.abs(value), lang).replace(/^\+/, "");
      return es
        ? `${label}: ${value < 0 ? "se han recuperado" : "se han añadido"} de media ${duration} de retraso por tren ${period}, respecto a la parada anterior.`
        : `${label}: ${duration} of delay was ${value < 0 ? "recovered" : "added"} on average per train ${period}, compared with the previous stop.`;
    }
    case "mean": {
      const duration = formatCompactDelay(Math.abs(value), lang).replace(/^\+/, "");
      return es
        ? `${label}: el ${value < 0 ? "adelanto" : "retraso"} medio ${period} es de ${duration}${unit ? ` por ${unit}` : ""}.`
        : `${label}: the average ${value < 0 ? "early arrival" : "delay"} ${period} is ${duration}${unit ? ` per ${unit}` : ""}.`;
    }
    case "punctuality":
      return es ? `${label}: el ${formatPercent(value)} de las observaciones con evidencia llegaron con 2 minutos de retraso o menos ${period}.` : `${label}: ${formatPercent(value)} of observations with evidence arrived no more than 2 minutes late ${period}.`;
    case "coverage":
      return es ? `${label}: hay evidencia utilizable para el ${formatPercent(value)} de las observaciones programadas ${period}.` : `${label}: usable evidence is available for ${formatPercent(value)} of scheduled observations ${period}.`;
    case "scheduled":
      return es ? `${label}: ${value} ${unit ?? "observaciones"} programadas ${period}.` : `${label}: ${value} scheduled ${unit ?? "observations"} ${period}.`;
    case "sample":
      return es ? `${label}: ${value} observaciones utilizadas para calcular este dato ${period}.` : `${label}: ${value} observations were used to calculate this value ${period}.`;
    case "rank":
      return es ? `${label}: posición ${value} en este ranking ${period}.` : `${label}: position ${value} in this ranking ${period}.`;
  }
}

export function matrixExplanation(cell: MatrixCell, station: string, lang: Lang): string {
  const es = lang === "es";
  const prefix = es ? `La parada de las ${formatMadridTime(cell.scheduledAt, lang)} en ${station}` : `The ${formatMadridTime(cell.scheduledAt, lang)} stop at ${station}`;
  switch (matrixCellPresentation(cell).kind) {
    case "canceled": return es ? `${prefix} fue cancelada.` : `${prefix} was canceled.`;
    case "skipped": return es ? `${prefix} fue omitida.` : `${prefix} was skipped.`;
    case "missing": return es ? `${prefix} no tiene evidencia utilizable de retraso.` : `${prefix} has no usable delay evidence.`;
    case "pending": return es ? `${prefix} está pendiente de evidencia.` : `${prefix} is awaiting evidence.`;
    default: {
      const seconds = cell.delaySeconds ?? 0;
      const duration = formatCompactDelay(Math.abs(seconds), lang).replace(/^\+/, "");
      if (seconds === 0) return es ? `${prefix} tiene registrado un retraso de cero segundos.` : `${prefix} has a recorded delay of zero seconds.`;
      return es ? `${prefix} tiene registrados ${duration} de ${seconds < 0 ? "adelanto" : "retraso"}.` : `${prefix} has a recorded ${seconds < 0 ? "early arrival" : "delay"} of ${duration}.`;
    }
  }
}
