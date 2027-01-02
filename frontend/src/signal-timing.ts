import { SignalClock, SignalTiming } from './contracts';
import { en, t } from './strings';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export function senderClock(clock: SignalClock | undefined, received: number) {
  const minute = clock?.moy;
  const milliseconds = clock?.ms_in_minute;
  if (minute == null || milliseconds == null || !Number.isInteger(minute) || !Number.isInteger(milliseconds) ||
      minute < 0 || minute >= 527_040 || milliseconds < 0 || milliseconds >= MINUTE_MS) return undefined;
  const offset = minute * MINUTE_MS + milliseconds;
  const receiptMs = received / 1000;
  const receiptYear = new Date(receiptMs).getUTCFullYear();
  const candidates = [receiptYear - 1, receiptYear, receiptYear + 1].flatMap(year => {
    const start = Date.UTC(year, 0, 1);
    const candidate = start + offset;
    return candidate < Date.UTC(year + 1, 0, 1) && Math.abs(candidate - receiptMs) <= DAY_MS ? [candidate] : [];
  });
  return { utcOffsetMs: offset, generatedUs: candidates.length === 1 ? candidates[0] * 1000 : undefined };
}

export function timingReason(reason?: string): string {
  const key = `signalReason_${reason ?? 'legacy'}` as keyof typeof en;
  return Object.hasOwn(en, key) ? t(key) : t('signalTimingUnavailable');
}

function number(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(value);
}

function bound(ms: number, upper: boolean): number {
  return ms > 0 && ms < 1000 ? ms / 1000 : (upper ? Math.ceil(ms / 1000) : Math.floor(ms / 1000));
}

function seconds(value: number, locale?: string): string {
  return t('signalSeconds', { seconds: number(value, locale) });
}

export function exactSeconds(milliseconds: number, locale?: string): string {
  return seconds(milliseconds / 1000, locale);
}

function estimate(ms: number, likely: boolean, detail: boolean, locale?: string): string {
  if (ms === 0) return t('signalDue');
  if (ms < 1000) return t(likely && detail ? 'signalLikelyUnderSecond' : 'signalUnderSecond');
  const time = seconds(Math.round(ms / 1000), locale);
  return t(likely ? (detail ? 'signalChangeLikely' : 'signalLikely') : (detail ? 'signalChangeScheduled' : 'signalScheduled'), { time });
}

export function predictionWindow(timing: SignalTiming | undefined, locale?: string): string | undefined {
  const first = timing?.earliest_ms;
  const last = timing?.latest_ms;
  return first != null && last != null && first !== last ? t('signalSecondsRange', {
    lower: number(bound(first, false), locale), upper: number(bound(last, true), locale),
  }) : undefined;
}

export function predictionText(timing: SignalTiming | undefined, locale?: string, detail = false): string {
  const first = timing?.earliest_ms;
  const last = timing?.latest_ms;
  if (first == null || timing?.reason) return detail ? t('signalTimingUnavailable') : '—';
  if (first === last) return estimate(first, false, detail, locale);
  if (timing?.likely_ms != null) return estimate(timing.likely_ms, true, detail, locale);
  if (last == null) return first === 0 ? t('signalEarliestNow') : t(detail ? 'signalEarliest' : 'signalAtLeast', { time: seconds(bound(first, false), locale) });
  if (first === 0) return t(detail ? 'signalLatest' : 'signalWithin', { time: seconds(bound(last, true), locale) });
  const range = predictionWindow(timing, locale)!;
  return detail ? t('signalChangeWindow', { range }) : range;
}

export function predictionScale(timings: (SignalTiming | undefined)[]): number {
  const endpoints = timings.flatMap(timing => timing?.reason ? [] :
    [timing?.latest_ms, timing?.likely_ms].filter((ms): ms is number => ms != null && ms <= 120_000));
  const maximum = Math.max(0, ...endpoints);
  return [30_000, 60_000, 120_000].find(scale => scale >= maximum)!;
}
