import { t } from './strings';

export const messageTypes = ['CAM', 'DENM', 'MAPEM', 'SPATEM', 'IVIM', 'SREM', 'SSEM'];

export function localTime(value?: number | null, language?: string, timeZone?: string): string {
  if (value == null || !Number.isFinite(value)) return t('noRecord');
  return new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'medium', timeZone }).format(value / 1000);
}

export function localInput(value: string, timeZone?: string): number | undefined {
  if (!value) return undefined;
  if (!timeZone) return new Date(value).valueOf() * 1000;
  const utc = new Date(`${value}Z`).valueOf();
  if (!Number.isFinite(utc)) return undefined;
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const wallTime = (time: number) => Date.parse(`${formatter.format(time).replace(' ', 'T')}Z`);
  let candidate = utc;
  for (let attempt = 0; attempt < 3; attempt++) {
    const offset = utc - wallTime(candidate);
    if (!offset) return candidate * 1000;
    candidate += offset;
  }
  return undefined;
}

export function amount(value?: number): string {
  if (value == null) return t('noRecord');
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const power = clampExponent(value);
  return `${(value / 1024 ** power).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[power]}`;
}

function clampExponent(value: number): number {
  return Math.min(4, Math.max(0, Math.floor(Math.log(Math.max(value, 1)) / Math.log(1024))));
}

export function duration(value: number, language?: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - value / 1000) / 1000));
  const brackets = [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']] as const;
  const [division, unit] = brackets.find(([size]) => seconds >= size) ?? brackets[3];
  return new Intl.RelativeTimeFormat(language, { numeric: 'always' }).format(-Math.floor(seconds / division), unit);
}

export function identifier(value: string): number | undefined {
  if (!value) return undefined;
  const result = Number(value);
  if (!/^\d+$/.test(value) || result < 0 || result > 4294967295) throw Error(t('invalidStation'));
  return result;
}

export function textValue(value: unknown): string {
  return value == null ? t('noRecord') : typeof value === 'string' ? value : JSON.stringify(value);
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return t('failed');
}
