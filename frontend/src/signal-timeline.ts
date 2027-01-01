import { Cursor, Filters, Group, Packet, Page, SignalIntersection } from './contracts';
import { button, element, input, labeled } from './dom';
import { errorText } from './format';
import { signalIntersectionName, signalPhase } from './signal-groups';
import { t } from './strings';

import { HOLD_US, WINDOW_US } from './intersection-replay';
const PAGE = 500;
const WINDOW_MS = WINDOW_US / 1000;

export type Sample = { at: number; phase: string; until?: number };
type Segment = { start: number; end: number; phase: string };
type Report = { intersection: SignalIntersection; lanes: Map<number, Sample[]> };
type ReadPage = (filters: Filters, limit: number, cursor?: Cursor) => Promise<Page<Packet>>;
export type TimelineIntersection = Pick<SignalIntersection, 'intersection_id' | 'region'>;

function collectReports(packets: Packet[]): Report[] {
  const reports = new Map<string, Report>();
  for (const packet of packets) {
    for (const intersection of packet.signal_intersections ?? []) {
      const { intersection_id, region } = intersection;
      const key = `${region ?? ''}/${intersection_id}`;
      let report = reports.get(key);
      if (!report) reports.set(key, report = { intersection, lanes: new Map() });
      for (const { group, phase } of intersection.groups) {
        let samples = report.lanes.get(group);
        if (!samples) report.lanes.set(group, samples = []);
        const last = samples.at(-1);
        if (last?.at === packet.received_us) last.phase = phase;
        else samples.push({ at: packet.received_us, phase });
      }
    }
  }
  return [...reports.values()].sort((a, b) => a.intersection.intersection_id - b.intersection.intersection_id
    || (a.intersection.region ?? -1) - (b.intersection.region ?? -1));
}

export function phaseSegments(samples: Sample[], start: number, end: number): Segment[] {
  const segments: Segment[] = [];
  for (const [index, sample] of samples.entries()) {
    const from = Math.max(start, sample.at);
    const to = Math.min(end, sample.at + HOLD_US, sample.until ?? end, samples[index + 1]?.at ?? end);
    if (from >= to) continue;
    const last = segments.at(-1);
    if (last?.phase === sample.phase && last.end === from) last.end = to;
    else segments.push({ start: from, end: to, phase: sample.phase });
  }
  return segments;
}

export class SignalTimeline {
  readonly dialog = element('dialog', { className: 'signal-timeline' });
  private readonly body = element('div', { className: 'timeline-body' });
  private readonly context = element('p', { className: 'timeline-context' });
  private sequence = 0;

  constructor(dismiss: () => void, private readonly readPage: ReadPage) {
    const title = element('h2', { text: t('signalTimeline') });
    title.id = 'signal-timeline-title';
    const close = button('×', dismiss, 'close');
    close.setAttribute('aria-label', t('signalTimelineClose'));
    close.autofocus = true;
    this.dialog.setAttribute('aria-labelledby', title.id);
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
    this.dialog.append(element('div', { className: 'inspector-head' }, element('div', {}, title, this.context), close), this.body);
  }

  open(group: Group, label: string, filters: Filters, date: (value: number) => string, clock: (value: number) => string,
    intersection?: TimelineIntersection, explore?: (packet: Packet, entry: number, cursor: number, group?: number) => void): void {
    this.context.textContent = label;
    const latestEnd = group.last_received_us + 1_000_000;
    const oldest = Math.floor((latestEnd - 1 - group.first_received_us) / WINDOW_US);
    const chart = element('div', { className: 'timeline-chart' });
    chart.setAttribute('aria-busy', 'true');
    const dateRange = element('p', { className: 'timeline-range' });
    dateRange.setAttribute('role', 'status');
    const earlier = button(t('signalEarlier'), () => void load(windowIndex + 1));
    const later = button(t('signalLater'), () => void load(windowIndex - 1));
    const position = input('range', String(oldest), { min: '0', max: String(oldest), step: '1' });
    const navigation = element('div', { className: 'timeline-navigation' }, earlier, labeled(t('signalWindow'), position), later);
    navigation.hidden = oldest === 0;
    position.addEventListener('change', () => void load(oldest - position.valueAsNumber));
    position.addEventListener('input', () => position.setAttribute('aria-valuetext', rangeLabel(oldest - position.valueAsNumber)));
    this.body.replaceChildren(dateRange, navigation, chart);
    let windowIndex = 0;
    const rangeLabel = (index: number) => {
      const end = latestEnd - index * WINDOW_US;
      return t('dateTime', { start: date(Math.max(0, end - WINDOW_US)), end: date(end) });
    };
    const load = async (index: number) => {
      const sequence = ++this.sequence;
      windowIndex = index;
      earlier.disabled = index >= oldest;
      later.disabled = index <= 0;
      position.valueAsNumber = oldest - index;
      const end = latestEnd - index * WINDOW_US;
      const start = Math.max(0, end - WINDOW_US);
      const range = rangeLabel(index);
      position.setAttribute('aria-valuetext', range);
      dateRange.textContent = range;
      chart.setAttribute('aria-busy', 'true');
      chart.replaceChildren(element('p', { text: t('loading') }));
      try {
        const packets: Packet[] = [];
        const restriction = { ...filters, start_us: Math.max(group.first_received_us, start - HOLD_US),
          end_us: Math.min(end, group.last_received_us + 1) };
        let cursor: Cursor | undefined | null;
        do {
          const page = await this.readPage(restriction, PAGE, cursor ?? undefined);
          if (sequence !== this.sequence) return;
          for (const packet of page.items) {
            const reports = intersection ? packet.signal_intersections?.filter(report =>
              report.intersection_id === intersection.intersection_id && report.region === intersection.region) : packet.signal_intersections;
            if (reports?.length) packets.push({ ...packet, signal_intersections: reports.map(report => ({
              ...report, index: report.index ?? packet.signal_intersections?.indexOf(report),
            })) });
          }
          cursor = page.cursor;
        } while (cursor);
        chart.replaceChildren(timelineChart(packets.reverse(), start, end, clock, explore));
      } catch (error) {
        if (sequence !== this.sequence) return;
        chart.replaceChildren(element('div', { className: 'request-error' },
          element('p', { className: 'error', text: errorText(error) }), button(t('retry'), () => void load(index))));
      } finally {
        if (sequence === this.sequence) chart.removeAttribute('aria-busy');
      }
    };
    this.dialog.showModal();
    this.body.scrollTop = 0;
    void load(0);
  }

  dismiss(): void {
    this.sequence++;
    this.dialog.close();
    this.body.replaceChildren();
  }
}

function timelineChart(packets: Packet[], start: number, end: number, clock: (value: number) => string,
  explore?: (packet: Packet, entry: number, cursor: number, group?: number) => void): HTMLElement {
  const position = input('range', String(WINDOW_MS), { min: '0', max: String(WINDOW_MS), step: '100' });
  const timeLabel = element('span');
  const controls = element('label', { className: 'timeline-cursor timeline-grid' }, timeLabel, position);
  const timeLabels = [0, 0.25, 0.5, 0.75, 1].map(fraction => element('span', { text: clock(start + (end - start) * fraction) }));
  const axis = element('div', { className: 'timeline-axis timeline-grid' }, element('div', { className: 'timeline-ticks' }, ...timeLabels));
  axis.setAttribute('aria-hidden', 'true');
  const chart = element('div', {}, element('div', { className: 'timeline-ruler' }, controls, axis));
  const lanes: { segments: Segment[]; value: HTMLElement }[] = [];
  const percent = (time: number) => (time - start) * 100 / (end - start);

  let cursorTime = start;
  const read = (at: number) => {
    cursorTime = at;
    chart.style.setProperty('--timeline-cursor', `${percent(at)}%`);
    const time = clock(at);
    timeLabel.textContent = t('signalReadAt', { time });
    position.setAttribute('aria-valuetext', time);
    for (const { segments, value } of lanes) {
      const segment = segments.find(segment => segment.start <= at && at < segment.end);
      if (segment) {
        const { category, label } = signalPhase(segment.phase);
        value.className = `timeline-phase signal-state signal-${category}`;
        value.textContent = label;
      } else {
        value.className = 'timeline-phase';
        value.textContent = t('signalNoReport');
      }
    }
  };
  position.max = String(Math.ceil((end - start) / 1000));
  position.addEventListener('input', () => read(Math.min(end - 1, start + position.valueAsNumber * 1000)));

  for (const { intersection, lanes: samples } of collectReports(packets)) {
    const heading = element('h3', { text: signalIntersectionName(intersection) });
    const list = element('ul', { className: 'timeline-lanes' });
    const opens = (group?: number) => {
      const match = (packet: Packet) => packet.signal_intersections?.some(report =>
        report.region === intersection.region && report.intersection_id === intersection.intersection_id);
      const packet = packets.findLast(packet => packet.received_us <= cursorTime && match(packet))
        ?? packets.find(match);
      const entry = packet?.signal_intersections?.findIndex(report =>
        report.region === intersection.region && report.intersection_id === intersection.intersection_id);
      if (packet && entry != null && entry >= 0) explore?.(packet, packet.signal_intersections?.[entry].index ?? entry, cursorTime, group);
    };
    for (const [group, observations] of [...samples].sort(([a], [b]) => a - b)) {
      const segments = phaseSegments(observations, start, end);
      if (!segments.length) continue;
      const track = element('div', { className: 'timeline-track' });
      track.setAttribute('aria-hidden', 'true');
      track.addEventListener('click', event => {
        const rect = track.getBoundingClientRect();
        const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
        const at = Math.min(end - 1, start + Math.round((end - start) * fraction));
        position.valueAsNumber = Math.round((at - start) / 1000);
        read(at);
      });
      for (const segment of segments) {
        const { category, label } = signalPhase(segment.phase);
        const block = element('span', { className: `timeline-segment signal-${category}`, title: label });
        block.style.insetInlineStart = `${percent(segment.start)}%`;
        block.style.width = `${percent(segment.end) - percent(segment.start)}%`;
        track.append(block);
      }
      const value = element('span', { className: 'timeline-phase' });
      lanes.push({ segments, value });
      list.append(element('li', { className: 'timeline-grid' }, explore ? button(t('signalGroup', { group }), () => opens(group), 'quiet') : element('span', { text: t('signalGroup', { group }) }), track, value));
    }
    if (list.childElementCount) chart.append(element('section', { className: 'timeline-intersection' }, heading, explore ? button('Explore intersection', () => opens()) : null, list));
  }
  if (!lanes.length) return element('p', { className: 'empty', text: t('signalEmpty') });
  const latest = Math.max(start, packets.at(-1)?.received_us ?? start);
  position.valueAsNumber = Math.round((latest - start) / 1000);
  read(latest);
  const categories = [['stop', 'signalStop'], ['green', 'signalGreen'], ['transition', 'signalTransition'],
    ['dark', 'signalDark'], ['unknown', 'signalUnknown']] as const;
  chart.prepend(element('ul', { className: 'timeline-key' }, ...categories.map(([category, label]) =>
    element('li', { className: `signal-state signal-${category}`, text: t(label) }))));
  chart.append(element('p', { className: 'form-note', text: t('signalTimelineNote') }));
  return chart;
}
