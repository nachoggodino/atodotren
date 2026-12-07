import type { Lang, MatrixCell } from "./contracts";
import { PUNCTUALITY_THRESHOLD_SECONDS } from "./delay-policy";
import { formatMadridTime, formatPercent } from "./format";
import { matrixCellPresentation } from "./matrix-presentation";

export type TableMetric = "mean" | "added" | "punctuality" | "coverage" | "scheduled" | "sample" | "rank";
export type TableEntity = "station" | "line" | "hour" | "segment";
export type TableHelpContext = { readonly kind: TableEntity; readonly today?: boolean; readonly unit?: "stops" | "journeys" };

function duration(seconds: number, lang: Lang): string {
  const value = Math.round(Math.abs(seconds));
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  const parts: string[] = [];
  if (minutes > 0) parts.push(`${minutes} ${lang === "es" ? minutes === 1 ? "minuto" : "minutos" : minutes === 1 ? "minute" : "minutes"}`);
  if (rest > 0 || minutes === 0) parts.push(`${rest} ${lang === "es" ? rest === 1 ? "segundo" : "segundos" : rest === 1 ? "second" : "seconds"}`);
  return parts.join(lang === "es" ? " y " : " and ");
}

function location(lang: Lang, label: string, kind: TableEntity): string {
  const es = lang === "es";
  if (kind === "line") return es ? `de la línea ${label}` : `on line ${label}`;
  if (kind === "station") return es ? `en ${label}` : `at ${label}`;
  if (kind === "segment") return es ? `en el tramo ${label.replace(" → ", " a ")}` : `on the section from ${label.replace(" → ", " to ")}`;
  const hour = /^(\d{1,2})(?::00|h)?$/.exec(label.trim());
  if (hour !== null && Number(hour[1]) < 24) {
    const start = Number(hour[1]);
    return es ? `entre las ${start}:00 y las ${start}:59` : `between ${start}:00 and ${start}:59`;
  }
  return es ? `a las ${label}` : `at ${label}`;
}

export function tableExplanation(lang: Lang, label: string, metric: TableMetric, value: number | null, context: TableHelpContext): string {
  const es = lang === "es";
  const where = location(lang, label, context.kind);
  const today = context.today ? es ? " hoy" : " today" : "";
  const journeys = context.unit === "journeys";
  const plural = es ? journeys ? "trayectos" : "paradas" : journeys ? "journeys" : "stops";
  const trains = es ? `Los trenes ${context.kind === "hour" ? "que circulaban " : ""}${where}` : `Trains ${context.kind === "hour" ? "running " : ""}${where}`;
  const subject = context.kind === "line" ? es ? `La línea ${label}` : `Line ${label}` : context.kind === "station" ? es ? `La estación de ${label}` : `${label} station` : context.kind === "segment" ? es ? `El tramo ${label.replace(" → ", " a ")}` : `The section from ${label.replace(" → ", " to ")}` : es ? `La franja ${where}` : `The time slot ${where}`;
  if (value === null) return es ? `No hay suficientes datos de los trenes ${where} para calcular este valor.` : `There is not enough train data ${where} to calculate this value.`;
  switch (metric) {
    case "added": {
      if (value === 0) return es ? `${subject} no ha añadido retraso de media${today}, respecto a la parada anterior.` : `${subject} has added no delay on average${today}, compared with the previous stop.`;
      const time = duration(value, lang);
      return es
        ? `${subject} ha ${value < 0 ? "recuperado" : "añadido"}${today} de media ${time} ${value < 0 ? "por tren" : "al retraso de cada tren"}, respecto a la parada anterior.`
        : `${subject} has ${value < 0 ? "recovered" : "added"} an average of ${time} ${value < 0 ? "per train" : "of delay per train"}${today}, compared with the previous stop.`;
    }
    case "mean": {
      const time = duration(value, lang);
      const per = es ? journeys ? " por trayecto" : " por parada" : journeys ? " per journey" : " per stop";
      if (context.kind === "station") return es ? `El ${value < 0 ? "adelanto" : "retraso"} medio de los trenes en ${label} ha sido de ${time}${today}.` : `The average ${value < 0 ? "early arrival" : "delay"} of trains at ${label} has been ${time}${today}.`;
      return es ? `${trains} han ${value < 0 ? "llegado con un adelanto medio" : "sufrido un retraso medio"} de ${time}${per}${today}.` : `${trains} have ${value < 0 ? "arrived an average of" : "experienced an average delay of"} ${time}${value < 0 ? " early" : ""}${per}${today}.`;
    }
    case "punctuality": {
      const threshold = PUNCTUALITY_THRESHOLD_SECONDS / 60;
      const arrival = journeys ? es ? "al final de sus trayectos" : "at the end of their journeys" : context.kind === "station" ? es ? "a la estación" : "at the station" : es ? "a las paradas" : "at stops";
      return es ? `${trains} han llegado ${arrival} el ${formatPercent(value)} de las veces con un retraso de ${threshold} minutos o menos${today} (entre las llegadas con retraso conocido).` : `${trains} have arrived ${arrival} no more than ${threshold} minutes late ${formatPercent(value)} of the time${today} (among arrivals with known delay).`;
    }
    case "coverage":
      return es ? `Se conoce el retraso de los trenes en el ${formatPercent(value)} de los ${journeys ? "trayectos programados" : "pasos por paradas programados"} ${where}${today}.` : `Train delay is known for ${formatPercent(value)} of scheduled ${plural} ${where}${today}.`;
    case "scheduled":
      return es ? `Se han programado ${value} ${plural} de trenes ${where}${today}.` : `${value} train ${plural} have been scheduled ${where}${today}.`;
    case "sample":
      return context.kind === "segment"
        ? es ? `Se ha calculado este dato a partir de ${value} pasos de trenes ${where}${today}.` : `This figure is based on ${value} train passages ${where}${today}.`
        : es ? `Se ha calculado este dato a partir de ${value} ${plural} de trenes ${where}${today}.` : `This figure is based on ${value} train ${plural} ${where}${today}.`;
    case "rank":
      return es ? `${subject} ocupa el puesto ${value} de este ranking${today}.` : `${subject} ranks ${value} in this table${today}.`;
  }
}

export function matrixExplanation(cell: MatrixCell, station: string, lang: Lang): string {
  const es = lang === "es";
  const time = formatMadridTime(cell.scheduledAt, lang);
  const train = es ? `El tren con parada prevista a las ${time} en ${station}` : `The train scheduled to stop at ${station} at ${time}`;
  switch (matrixCellPresentation(cell).kind) {
    case "canceled": return es ? `La parada del tren a las ${time} en ${station} fue cancelada.` : `The train's stop at ${station} at ${time} was canceled.`;
    case "skipped": return es ? `${train} no realizó esa parada.` : `${train} skipped that stop.`;
    case "missing": return es ? `No se conoce el retraso del tren con parada prevista a las ${time} en ${station}.` : `The delay of the train scheduled to stop at ${station} at ${time} is unknown.`;
    case "pending": return es ? `Todavía no se conoce el retraso del tren con parada prevista a las ${time} en ${station}.` : `The delay of the train scheduled to stop at ${station} at ${time} is not yet known.`;
    default: {
      const seconds = cell.delaySeconds ?? 0;
      if (seconds === 0) return es ? `${train} ha llegado a su hora.` : `${train} arrived on time.`;
      return es ? `${train} ha registrado ${duration(seconds, lang)} de ${seconds < 0 ? "adelanto" : "retraso"}.` : `${train} recorded ${duration(seconds, lang)} of ${seconds < 0 ? "early arrival" : "delay"}.`;
    }
  }
}
