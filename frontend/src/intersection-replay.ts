import { Id, SignalReport } from './contracts';

export const WINDOW_US = 60_000_000;
export const HOLD_US = 2_000_000;

function compareId(a: Id, b: Id): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x === y ? 0 : x < y ? -1 : 1;
}

export function throughCursor(reports: SignalReport[], at: number, anchor?: Id): number {
  let left = 0;
  let right = reports.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    const report = reports[middle];
    if (report.received_us < at || (report.received_us === at && (anchor == null || compareId(report.packet_id, anchor) <= 0))) {
      left = middle + 1;
    } else right = middle;
  }
  return left;
}

export function signalAt(reports: SignalReport[], at: number, anchor?: Id) {
  const boundary = throughCursor(reports, at, anchor);
  const latest = reports[boundary - 1];
  const groups = new Map<number, string>();
  if (!latest || at >= latest.received_us + HOLD_US) return { latest, groups };
  for (let index = boundary - 1; index >= 0; index--) {
    const report = reports[index];
    if (at >= report.received_us + HOLD_US || report.revision !== latest.revision ||
        report.source?.layout_key !== latest.source?.layout_key || report.reason !== latest.reason) break;
    for (const { group, phase } of report.groups) if (!groups.has(group)) groups.set(group, phase);
  }
  return { latest, groups };
}
