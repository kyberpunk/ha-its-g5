import { Id, SignalClock, SignalGroup, SignalTiming, SignalTimingDetail } from './contracts';
import { button, details, element } from './dom';
import { signalPhase } from './signal-groups';
import { exactSeconds, predictionScale, predictionText, predictionWindow, senderClock, timingReason } from './signal-timing';
import { t } from './strings';

export interface PredictionReport {
  packet_id: Id;
  received_us: number;
  clock?: SignalClock;
  groups: SignalGroup[];
  reason?: string;
}

interface Options {
  time: (value: number) => string;
  locale?: string;
  selected?: number;
  select?: (group: number) => void;
  explore?: (group: number) => void;
  raw?: SignalTimingDetail[];
}

const markNames = {
  startTime: 'signalMarkStart', minEndTime: 'signalMarkMinimum', maxEndTime: 'signalMarkMaximum',
  likelyTime: 'signalMarkLikely', confidence: 'signalMarkConfidence', nextTime: 'signalMarkRecurrence',
} as const;

function rawDetails(clock?: SignalClock, groups: SignalTimingDetail[] = []): HTMLElement {
  const section = details(t('signalTimingDetails'));
  if (clock) {
    section.append(element('p', { className: 'form-note', text: t('signalRawClock', {
      moy: clock.moy ?? '—', milliseconds: clock.ms_in_minute ?? '—',
    }) }));
    if (clock.status) {
      section.append(element('p', { className: 'form-note', text: t('signalRawStatus', {
        bits: clock.status[0].toString(2).padStart(clock.status[1], '0'),
      }) }));
    }
  }
  if (groups.length) section.append(element('p', { className: 'form-note', text: t('signalRawMarkUnits') }));
  for (const group of groups) {
    const sequence = element('ol');
    group.events.forEach((event, index) => {
      const phase = signalPhase(event.phase).label;
      const heading = index === 0 ? t('signalReportedEvent', { phase }) : t('signalPredictedEvent', { number: index, phase });
      const marks = Object.entries(markNames).flatMap(([key, label]) => {
        const value = event.marks?.[key];
        return value == null ? [] : [element('div', {}, element('dt', { text: t(label) }), element('dd', { text: String(value) }))];
      });
      sequence.append(element('li', {}, element('strong', { text: heading }),
        marks.length ? element('dl', { className: 'metrics' }, ...marks)
          : element('p', { className: 'form-note', text: timingReason('missing_timing') })));
    });
    section.append(sequence);
  }
  return section;
}

function trackFor(timing: SignalTiming | undefined, scale: number): HTMLElement {
  const track = element('span', { className: 'prediction-track' });
  track.setAttribute('aria-hidden', 'true');
  if (timing?.reason) return track;
  const first = timing?.earliest_ms;
  const last = timing?.latest_ms;
  const midpoint = timing?.likely_ms ?? (first === last ? first : undefined);
  const position = (ms: number) => `${100 * ms / scale}%`;
  if (first != null && last != null && first < last && last <= scale) {
    const band = element('span', { className: 'prediction-band' });
    band.style.insetInlineStart = position(first);
    band.style.width = position(last - first);
    track.append(band);
  }
  if (midpoint != null && midpoint <= scale) {
    const tick = element('span', { className: 'prediction-tick' });
    tick.style.insetInlineStart = position(midpoint);
    track.append(tick);
  }
  return track;
}

function groupDetail(group: SignalGroup, report: PredictionReport, options: Options): HTMLElement {
  const timing = group.timing;
  const first = timing?.earliest_ms;
  const last = timing?.latest_ms;
  const likely = timing?.likely_ms;
  const clock = senderClock(report.clock, report.received_us);
  const at = (delta: number) => {
    if (!clock) return '';
    if (clock.generatedUs != null) return options.time(clock.generatedUs + delta * 1000);
    const utc = new Date(clock.utcOffsetMs + delta).toISOString().slice(11, 19);
    return t('signalUncertainDate', { time: utc });
  };
  const window = predictionWindow(timing, options.locale);
  const date = likely != null ? t('signalLikelyAtClock', { time: at(likely) })
    : first != null && last === first ? t('signalAtClock', { time: at(first) })
    : first != null && last == null ? t('signalEarliestAtClock', { time: at(first) }) : '';
  const windowLabel = window
    ? `${t('signalReportedWindow', { range: window })}${clock ? ` · ${at(first!)} – ${at(last!)}` : ''}` : '';
  const values = [...new Set([first, likely, last])].filter((ms): ms is number => ms != null);
  const exact = values.some(ms => ms % 1000) ? values.map(ms => exactSeconds(ms, options.locale)).join(' · ') : '';
  const warnings = [timing?.reason, timing?.likely_reason, timing?.latest_reason].filter((reason): reason is string => Boolean(reason));
  const green = group.next_green;
  return element('div', { className: 'prediction-detail' },
    element('strong', { text: predictionText(timing, options.locale, true) }),
    clock && date ? element('p', { text: date }) : null,
    windowLabel ? element('p', { text: windowLabel }) : null,
    first != null && last == null && likely != null ? element('p', { text: t('signalEarliest', { time: exactSeconds(first, options.locale) }) }) : null,
    group.next_phase ? element('p', { text: `${t('signalPredictedNext', { phase: signalPhase(group.next_phase).label })}${first == null ? ` · ${t('signalTimingUnavailable')}` : ''}` }) : null,
    green ? element('p', { text: `${t('signalNextGreen', { estimate: predictionText(green, options.locale) })} · ${signalPhase(green.phase).label}` }) : null,
    first == null && !warnings.length ? element('p', { className: 'form-note', text: timingReason() }) : null,
    ...warnings.map(reason => element('p', { className: 'form-note', text: timingReason(reason) })),
    clock ? element('p', { className: 'form-note', text: t('signalGeneration', { time: at(0) }) }) : null,
    exact ? element('p', { className: 'form-note', text: exact }) : null,
    options.explore ? button(t('signalExploreGroup'), () => options.explore?.(group.group), 'quiet') : null,
    options.raw || report.clock ? rawDetails(report.clock, options.raw?.filter(item => item.group === group.group)) : null);
}

export class SignalPredictions {
  readonly root = element('section', { className: 'signal-predictions' });
  private report?: PredictionReport;
  private selected?: number;
  private gap?: string;

  show(report: PredictionReport | undefined, options: Options, gap = t('signalTimelineGap')): void {
    // Keep the selected controls and open timing disclosure stable between archive cursor ticks.
    if (report === this.report && options.selected === this.selected && gap === this.gap) return;
    this.report = report;
    this.selected = options.selected;
    this.gap = gap;
    const active = (this.root.getRootNode() as ShadowRoot).activeElement as HTMLElement | null;
    const focusGroup = this.root.contains(active) ? active?.dataset.predictionGroup : undefined;
    const title = element('h3', { text: t('signalPredictions') });
    if (!report) {
      this.root.replaceChildren(title, element('p', { className: 'form-note', text: gap }));
      return;
    }
    const source = element('p', { className: 'form-note', text: t('signalReportSource', {
      id: report.packet_id, time: options.time(report.received_us),
    }) });
    if (!report.groups.length) {
      this.root.replaceChildren(title, source, element('p', { className: 'form-note', text: report.reason ?? t('signalPacketEmpty') }));
      return;
    }
    const scale = predictionScale(report.groups.map(group => group.timing));
    const axis = element('div', { className: 'prediction-axis' },
      element('span', { text: t('signalPredictionAxis') }),
      element('div', { className: 'prediction-ticks' }, ...[0, 1, 2, 3].map(step =>
        element('span', { text: String(step * scale / 3000) }))));
    const list = element('ul', { className: 'prediction-groups' });
    const groups = [...report.groups].sort((a, b) => a.group - b.group);
    const selected = options.selected;
    const chosen = groups.find(group => group.group === selected);
    for (const group of groups) {
      const phase = signalPhase(group.phase);
      const toggle = button(t('signalGroup', { group: group.group }), () => {
        if (options.select) options.select(group.group);
        else this.show(report, { ...options, selected: group.group === selected ? undefined : group.group }, gap);
      }, 'quiet');
      toggle.dataset.predictionGroup = String(group.group);
      toggle.setAttribute('aria-expanded', String(chosen === group));
      const compact = predictionText(group.timing, options.locale);
      const window = group.timing?.likely_ms != null ? predictionWindow(group.timing, options.locale) : undefined;
      list.append(element('li', {},
        element('div', { className: 'prediction-row' }, element('div', { className: 'prediction-label' }, toggle,
          element('span', { className: `signal-state signal-${phase.category}`, text: phase.label })),
        trackFor(group.timing, scale),
        element('span', { className: 'prediction-estimate', text: window ? `${compact} · ${window}` : compact })),
        chosen === group ? groupDetail(group, report, options) : null));
    }
    this.root.replaceChildren(title, source, axis, list,
      selected != null && !chosen ? element('p', { className: 'form-note', text: t('signalGroupAbsent', { group: selected }) }) : '',
      element('p', { className: 'form-note', text: t('signalPredictionKey') }));
    if (focusGroup) this.root.querySelector<HTMLButtonElement>(`[data-prediction-group="${focusGroup}"]`)?.focus({ preventScroll: true });
  }
}
