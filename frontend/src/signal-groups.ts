import { SignalIntersection } from './contracts';
import { element } from './dom';
import { predictionText } from './signal-timing';
import { t } from './strings';

const categories = {
  stop: 'signalStop',
  green: 'signalGreen',
  transition: 'signalTransition',
  dark: 'signalDark',
  unknown: 'signalUnknown',
} as const;
type Category = keyof typeof categories;
type Phase = readonly [Category, Parameters<typeof t>[0]];
const unavailable: Phase = ['unknown', 'signalUnknown'];
const phases = new Map<string, Phase>([
  ['unavailable', unavailable],
  ['dark', ['dark', 'signalDark']],
  ['stop-Then-Proceed', ['stop', 'signalStopThenProceed']],
  ['stop-And-Remain', ['stop', 'signalStopAndRemain']],
  ['pre-Movement', ['transition', 'signalPreparing']],
  ['permissive-Movement-Allowed', ['green', 'signalPermissiveGreen']],
  ['protected-Movement-Allowed', ['green', 'signalProtectedGreen']],
  ['permissive-clearance', ['transition', 'signalPermissiveClearance']],
  ['protected-clearance', ['transition', 'signalProtectedClearance']],
  ['caution-Conflicting-Traffic', ['transition', 'signalCaution']],
]);

export function signalPhase(phase: string): { category: Category; label: string } {
  const [category, label] = phases.get(phase) ?? unavailable;
  return { category, label: t(label) };
}

export function signalIntersectionName(intersection: Pick<SignalIntersection, 'intersection_id' | 'region'>): string {
  return intersection.region == null ? t('signalIntersection', { id: intersection.intersection_id })
    : t('signalRegionalIntersection', { region: intersection.region, id: intersection.intersection_id });
}

export function signalGroups(intersections?: SignalIntersection[], rowKey?: string, locale?: string): HTMLElement {
  if (!intersections?.some(intersection => intersection.groups.length)) {
    return element('p', { className: 'form-note', text: t('signalPacketEmpty') });
  }
  const counts: Record<Category, number> = { stop: 0, green: 0, transition: 0, dark: 0, unknown: 0 };
  const details = element('details', { className: 'signal-groups' });
  if (rowKey != null) details.dataset.signalRow = rowKey;
  const reports = intersections.map(intersection => {
    const groups = [...intersection.groups].sort((a, b) => a.group - b.group);
    const items = groups.map(group => {
      const { category, label } = signalPhase(group.phase);
      counts[category]++;
      const estimate = predictionText(group.timing, locale);
      return element('li', { className: `signal-state signal-${category}`,
        text: `${t('signalGroup', { group: group.group })} · ${label}${estimate === '—' ? '' : ` · ${estimate}`}` });
    });
    return element('section', { className: 'signal-intersection' },
      element('strong', { text: signalIntersectionName(intersection) }),
      groups.some(group => group.timing) ? element('p', { className: 'form-note', text: t('signalAtReport') }) : null,
      element('ul', {}, ...items));
  });
  const count = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const badges = (Object.keys(categories) as Category[]).filter(category => counts[category]).map(category =>
    element('span', { className: `signal-state signal-${category}`, text: `${counts[category]} ${t(categories[category])}` }));
  details.append(element('summary', {},
    element('span', { className: 'signal-label', text: t(count === 1 ? 'oneReportedSignal' : 'reportedSignals', { count }) }),
    ...badges), ...reports);
  return details;
}
