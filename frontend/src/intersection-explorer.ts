import { Cursor, Filters, Id, IntersectionLayout, LaneConnection, LayoutReport, LayoutSource, Settings, SignalIntersection, SignalReport, SignalWindow } from './contracts';
import { button, element, input, labeled, select } from './dom';
import { errorText } from './format';
import { groupName, junctionName, laneName, laneNotes, layoutFacts, targetName } from './intersection-layout';
import { HOLD_US, predictionAt, signalAt, throughCursor, WINDOW_US } from './intersection-replay';
import { TrafficMap } from './map';
import { AuthenticatedTile } from './map-tiles';
import { signalPhase } from './signal-groups';
import { PredictionReport, SignalPredictions } from './signal-predictions';
import { t } from './strings';
import { phaseSegments, Sample } from './signal-timeline';

const PAGE_LIMIT = 500;
const REPLAY_CAP = 5000;
const MAX_PACKET_ID = '9223372036854775807';
type Direction = 'previous' | 'next';
type Selection = { type: 'group'; id: number }
  | { type: 'lane'; id: number; layoutKey?: string }
  | { type: 'movement'; id: LaneConnection; layoutKey?: string };
export interface IntersectionAnchor {
  packetId: Id;
  index: number;
  received: number;
  isMapem: boolean;
  scope: Filters;
  cursor?: number;
  group?: number;
  name?: string;
  station?: number | null;
  snapshot?: SignalIntersection;
}

export class IntersectionExplorer {
  readonly dialog = element('dialog', { className: 'intersection-explorer' });
  private readonly title = element('h2', { text: 'Intersection Explorer' });
  private readonly heading = element('p');
  private readonly facts = element('div');
  private readonly error = element('p', { className: 'form-note', text: '' });
  private readonly lanes = element('div', { className: 'junction-rows' });
  private readonly diagram = element('div', { className: 'junction-diagram' });
  private readonly trackLabel = element('p', { className: 'form-note' });
  private readonly phaseTrack = element('div', { className: 'junction-phase-track timeline-track' });
  private readonly readout = element('p', { className: 'junction-time' });
  private readonly source = element('p', { className: 'form-note' });
  private readonly signals = element('div', { className: 'junction-signals' });
  private readonly forecast = new SignalPredictions();
  private readonly previousReport = button(t('signalPreviousReport'), () => void this.stepReport('previous'));
  private readonly nextReport = button(t('signalNextReport'), () => void this.stepReport('next'));
  private readonly stepNote = element('p', { className: 'form-note' });
  private readonly reportControls = element('div', {}, element('div', { className: 'toolbar' }, this.previousReport, this.nextReport), this.stepNote);
  private readonly groups = select([]);
  private readonly sender = select([]);
  private readonly senderField = labeled('SPATEM sender', this.sender);
  private readonly scrub = input('range', '0', { min: '0', max: '60000' });
  private readonly speed = select([['0.5', '0.5×'], ['1', '1×'], ['2', '2×'], ['5', '5×']], '1');
  private readonly play = button('Play', () => this.playing ? this.pause() : this.playWindow());
  private readonly liveButton = button('Go live', () => this.goLive(), 'primary');
  private readonly earlier = button('Earlier minute', () => this.changeWindow(-1));
  private readonly later = button('Later minute', () => this.changeWindow(1));
  private readonly mapButton = button('Lane layout', () => this.changeView(false));
  private readonly diagramButton = button('Connection diagram', () => this.changeView(true));
  private readonly map: TrafficMap;
  private readonly cache = new Map<string, IntersectionLayout>();
  private anchor?: IntersectionAnchor;
  private baseLayout?: IntersectionLayout;
  private layout?: IntersectionLayout;
  private selection?: Selection;
  private windowStart = 0;
  private windowEnd = 0;
  private cursor = 0;
  private tie?: Id;
  private station?: number;
  private reports: SignalReport[] = [];
  private reportedGroups: number[] = [];
  private live = false;
  private playing = false;
  private visible = true;
  private polling = false;
  private loadedEnd = 0;
  private serverClock?: { at: number; tick: number };
  private timer?: number;
  private previousTick = 0;
  private lastReadTick = 0;
  private request = 0;
  private session = 0;
  private readonly loadingLayouts = new Set<string>();
  private failedSource?: string;
  private phaseKey = '';
  private drawEpoch = '';
  private truncated = false;
  private lastContiguous?: SignalReport;
  private fit = true;
  private navigation = 0;
  private seeking = false;
  private exhausted = new Set<Direction>();
  private originalSnapshot?: PredictionReport;

  constructor(close: () => void, fetchTile: AuthenticatedTile,
    private readonly requestLayout: (id: Id, index: number) => Promise<LayoutReport>,
    private readonly requestSignals: (filters: Record<string, unknown>) => Promise<SignalWindow>,
    private readonly requestAdjacent: (filters: Record<string, unknown>) => Promise<{ adjacent: Pick<SignalReport, 'packet_id' | 'received_us'> | null }>,
    private readonly formatTime: (value: number) => string,
    private readonly locale: () => string | undefined,
    private readonly accessFailed: () => void) {
    this.map = new TrafficMap(() => {}, () => {}, fetchTile, undefined, undefined, true);
    this.map.root.classList.add('junction-map');
    this.title.id = 'intersection-explorer-title';
    this.dialog.setAttribute('aria-labelledby', this.title.id);
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    const dismiss = button('×', close, 'close');
    dismiss.setAttribute('aria-label', 'Close Intersection Explorer');
    dismiss.autofocus = true;
    const laneDisclosure = element('details', { className: 'junction-connections' }, element('summary', { text: 'Lane connections' }),
      labeled('Signal group', this.groups), this.lanes);
    laneDisclosure.open = true;
    const views = element('div', { className: 'toolbar' }, this.mapButton, this.diagramButton);
    const map = element('section', { className: 'junction-views' }, views, this.map.root, this.diagram,
      element('p', { className: 'form-note', text: 'Lane centerlines use reported coordinates. Curved links illustrate the reported connections.' }));
    this.error.setAttribute('role', 'status');
    this.stepNote.setAttribute('role', 'status');
    this.dialog.append(element('div', { className: 'inspector-head' }, element('div', {}, this.title, this.heading), dismiss),
      element('div', { className: 'junction-body' }, this.error, this.facts,
        element('div', { className: 'junction-workspace' }, map, laneDisclosure),
        element('section', { className: 'junction-replay' }, element('h3', { text: 'Signal replay' }),
          element('p', { className: 'form-note', text: 'Times are MQTT receptions. A reported phase expires after two seconds or when the layout or source changes.' }),
          this.senderField, this.source,
          element('div', { className: 'toolbar' }, this.earlier, this.later, this.play, labeled('Speed', this.speed), this.liveButton,
            button(t('signalOriginalReport'), () => this.original())),
          this.readout, this.reportControls, labeled('Replay cursor', this.scrub),
          this.trackLabel, this.phaseTrack, this.signals, this.forecast.root)));
    this.phaseTrack.setAttribute('aria-hidden', 'true');
    this.phaseTrack.addEventListener('click', event => {
      const rect = this.phaseTrack.getBoundingClientRect();
      this.scrubTo(Math.min(this.windowEnd - 1, this.windowStart + Math.round((this.windowEnd - this.windowStart) * (event.clientX - rect.left) / rect.width)));
    });
    this.scrub.addEventListener('input', () => this.scrubTo(Math.min(this.windowEnd - 1, this.windowStart + this.scrub.valueAsNumber * 1000)));
    this.sender.addEventListener('change', () => {
      this.resetNavigation();
      this.station = this.sender.value ? Number(this.sender.value) : undefined;
      void this.load();
    });
    this.groups.addEventListener('change', () => this.choose(this.groups.value ? { type: 'group', id: Number(this.groups.value) } : undefined));
  }

  open(anchor: IntersectionAnchor, settings: Settings): void {
    this.dismiss();
    const session = ++this.session;
    const insideScope = anchor.received >= (anchor.scope.start_us ?? 0) && anchor.received < (anchor.scope.end_us ?? Infinity);
    this.anchor = insideScope ? anchor : { ...anchor, scope: {} };
    this.station = undefined;
    this.originalSnapshot = anchor.snapshot ? {
      packet_id: anchor.packetId, received_us: anchor.received, clock: anchor.snapshot.clock, groups: anchor.snapshot.groups,
    } : undefined;
    this.heading.textContent = anchor.name ?? '';
    this.error.textContent = '';
    this.selection = anchor.group == null ? undefined : { type: 'group', id: anchor.group };
    this.fit = true;
    this.map.configure(settings);
    this.dialog.showModal();
    this.setLayout();
    this.original(anchor.cursor);
    if (anchor.isMapem) void this.requestLayout(anchor.packetId, anchor.index).then(result => {
      if (session !== this.session) return;
      this.baseLayout = result.layout;
      this.remember(result.layout);
      this.update();
    }).catch(error => { if (session === this.session) this.handleError(error); });
    this.scheduleClock();
  }

  dismiss(): void {
    this.session++;
    this.request++;
    this.resetNavigation();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.playing = this.live = false;
    this.polling = false;
    this.anchor = undefined;
    this.baseLayout = this.layout = undefined;
    this.loadingLayouts.clear();
    this.failedSource = undefined;
    this.loadedEnd = 0;
    this.lastReadTick = 0;
    this.setReports([]);
    this.cache.clear();
    this.map.setLanes();
    this.map.unmount();
    this.dialog.close();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.previousTick = performance.now();
    if (!visible) {
      this.request++;
      this.resetNavigation();
      this.polling = false;
      clearTimeout(this.timer);
      this.timer = undefined;
    } else if (this.anchor) {
      this.scheduleClock();
      void this.load();
    }
  }

  packetsChanged(): void {
    if (this.anchor && this.visible && !this.polling && this.live && this.now() - this.loadedEnd >= 500_000) void this.load(true);
  }

  private original(at?: number): void {
    const anchor = this.anchor;
    if (!anchor) return;
    this.live = false;
    this.pause();
    this.resetNavigation();
    if (!anchor.isMapem) this.station = anchor.station ?? undefined;
    this.cursor = at ?? anchor.received;
    this.tie = this.cursor === anchor.received ? anchor.packetId : undefined;
    this.setWindow(this.cursor);
    void this.load();
  }

  private setWindow(at: number): void {
    const scope = this.anchor?.scope;
    this.windowStart = Math.max(scope?.start_us ?? 0, Math.floor(at / WINDOW_US) * WINDOW_US);
    this.windowEnd = Math.min(this.windowStart + WINDOW_US, scope?.end_us ?? this.now() + 1);
    // Opening a packet always includes its exact archive timestamp.
    this.windowEnd = Math.min(this.windowStart + WINDOW_US, Math.max(this.windowStart + 1, this.windowEnd, at + 1));
  }

  private now(): number {
    return Math.floor(this.serverClock ? this.serverClock.at + (performance.now() - this.serverClock.tick) * 1000 : Date.now() * 1000);
  }

  private goLive(): void {
    this.pause();
    this.resetNavigation();
    this.live = true;
    this.tie = undefined;
    this.cursor = this.now();
    void this.load();
  }

  private changeWindow(direction: number): void {
    const scope = this.anchor?.scope;
    const start = Math.max(scope?.start_us ?? 0, Math.floor(this.windowStart / WINDOW_US) * WINDOW_US + direction * WINDOW_US);
    if (start >= Math.min(scope?.end_us ?? Infinity, this.now()) || start === this.windowStart) return;
    this.pause();
    this.resetNavigation();
    this.live = false;
    this.tie = undefined;
    this.cursor = start;
    this.setWindow(start);
    void this.load();
  }

  private scrubTo(at: number): void {
    this.resetNavigation();
    const wasLive = this.live;
    this.cursor = Math.max(this.windowStart, at);
    this.tie = undefined;
    this.pause();
    this.live = false;
    if (wasLive && this.polling) {
      this.request++;
      this.polling = false;
    }
    this.update();
  }

  private playWindow(): void {
    this.resetNavigation();
    this.live = false;
    this.tie = undefined;
    if (this.cursor >= this.windowEnd - 1) this.cursor = this.windowStart;
    this.playing = true;
    this.previousTick = performance.now();
    this.update();
  }

  private resetNavigation(): void {
    this.navigation++;
    this.seeking = false;
    this.exhausted.clear();
    this.stepNote.textContent = '';
  }

  private async stepReport(direction: Direction): Promise<void> {
    const anchor = this.anchor;
    if (!anchor || this.live || this.station == null || this.seeking || this.polling || this.exhausted.has(direction)) return;
    this.pause();
    const start = anchor.scope.start_us ?? 0;
    const end = anchor.scope.end_us ?? Math.max(this.now() + 1, anchor.received + 1, this.cursor + 1);
    const boundary = throughCursor(this.reports, this.cursor, this.tie);
    // An anchored packet itself is excluded. In a gap, step to the nearest actual report.
    const from = this.reports[boundary - 1];
    const previousIndex = from?.received_us === this.cursor ? boundary - 2 : boundary - 1;
    const local = this.reports[direction === 'previous' ? previousIndex : boundary];
    if (local && !this.truncated && local.received_us >= start && local.received_us < end) {
      this.selectReport(local);
      return;
    }
    const request = ++this.navigation;
    this.seeking = true;
    this.stepNote.textContent = t('loading');
    this.update();
    try {
      const cursor: Cursor = [this.cursor, this.tie ?? (direction === 'previous' && from?.received_us === this.cursor
        ? from.packet_id : MAX_PACKET_ID)];
      const { adjacent } = await this.requestAdjacent({ packet_id: String(anchor.packetId), index: anchor.index,
        sender: this.station, direction, cursor, start_us: start, end_us: end });
      if (request !== this.navigation) return;
      if (adjacent) this.selectReport(adjacent);
      else if (adjacent === null) {
        this.exhausted.add(direction);
        this.stepNote.textContent = t(direction === 'previous' ? 'signalNoPreviousReport' : 'signalNoNextReport');
      } else this.stepNote.textContent = t('invalidResponse');
    } catch (error) {
      if (request !== this.navigation) return;
      if ((error as { code?: string })?.code === 'unauthorized') this.accessFailed();
      else this.stepNote.textContent = errorText(error);
    } finally {
      if (request === this.navigation) {
        this.seeking = false;
        this.update();
      }
    }
  }

  private selectReport(report: Pick<SignalReport, 'packet_id' | 'received_us'>): void {
    this.resetNavigation();
    this.cursor = report.received_us;
    this.tie = report.packet_id;
    if (this.cursor < this.windowStart || this.cursor >= this.windowEnd ||
        !this.reports.some(item => String(item.packet_id) === String(this.tie))) {
      this.setWindow(this.cursor);
      void this.load();
    } else this.update();
  }

  private pause(): void { this.playing = false; }

  private scheduleClock(): void {
    if (this.timer !== undefined || !this.visible || !this.anchor) return;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      const tick = performance.now();
      if (this.live) {
        this.cursor = this.now();
        if (!this.polling && this.cursor - this.loadedEnd >= 1_500_000) void this.load(true);
        this.update();
      } else if (this.playing && !this.polling) {
        this.cursor = Math.min(this.windowEnd - 1, this.cursor + Math.round((tick - this.previousTick) * 1000 * Number(this.speed.value)));
        if (this.cursor === this.windowEnd - 1) {
          const boundary = Math.min(this.anchor?.scope.end_us ?? Infinity, this.now());
          if (this.windowEnd + 100_000 < boundary) {
            this.cursor = this.windowEnd;
            this.setWindow(this.cursor);
            void this.load();
          } else this.pause();
        }
        this.update();
      } else if (!this.polling && tick - this.lastReadTick >= 15_000) {
        this.lastReadTick = tick;
        void this.verifyArchive();
      }
      this.previousTick = tick;
      this.scheduleClock();
    }, 100);
  }

  private async load(incremental = false): Promise<void> {
    const anchor = this.anchor;
    if (!anchor || !this.visible) return;
    const request = ++this.request;
    this.polling = true;
    this.lastReadTick = performance.now();
    if (this.live) {
      this.windowEnd = this.now() + 1;
      this.windowStart = Math.max(0, this.windowEnd - WINDOW_US);
    }
    const start = this.windowStart;
    const end = this.windowEnd;
    const since = incremental && this.loadedEnd >= start && this.loadedEnd < end
      ? Math.max(start, this.loadedEnd - HOLD_US) : undefined;
    if (since === undefined) {
      this.setReports([]);
      this.truncated = false;
      this.lastContiguous = undefined;
    }
    this.error.textContent = since === undefined ? 'Loading signal reports…' : '';
    this.update();
    let cursor: Cursor | undefined | null;
    let page: SignalWindow | undefined;
    const items: SignalReport[] = [];
    try {
      do {
        page = await this.requestSignals({ packet_id: String(anchor.packetId), index: anchor.index,
          start_us: start, end_us: end, sender: this.station, since_us: since, limit: PAGE_LIMIT, cursor: cursor ?? undefined });
        if (request !== this.request) return;
        this.station = page.sender ?? undefined;
        items.push(...page.items);
        cursor = page.cursor;
      } while (cursor && items.length < REPLAY_CAP);
      if (!page) return;
      const limited = Boolean(cursor);
      this.lastContiguous = items.at(-1);
      const tie = this.tie;
      if (limited && tie != null && !items.some(report => String(report.packet_id) === String(tie))) {
        const at = this.cursor;
        const pinned = await this.requestSignals({ packet_id: String(anchor.packetId), index: anchor.index,
          start_us: start, end_us: end, sender: this.station, limit: 1, cursor: [at, String(BigInt(tie) - 1n)] });
        if (request !== this.request) return;
        const report = pinned.items[0];
        if (report && String(report.packet_id) === String(tie) && this.tie === tie && this.cursor === at) {
          items[items.length - 1] = report;
        }
      }
      this.serverClock = { at: page.server_time_us, tick: performance.now() };
      this.loadedEnd = end;
      const existing = since === undefined ? [] : this.reports.filter(report => report.received_us >= start - HOLD_US && report.received_us < since);
      this.setReports([...existing, ...items].slice(-REPLAY_CAP));
      this.truncated ||= limited || existing.length + items.length > REPLAY_CAP;
      const senders = [...new Set([...page.senders, ...(this.station == null ? [] : [this.station])])];
      const options: [string, string][] = [['', 'Choose sender'], ...senders.map(id => [String(id), `Station ${id}`] as [string, string])];
      this.sender.replaceChildren(...select(options).children);
      this.sender.value = this.station == null ? '' : String(this.station);
      this.senderField.hidden = !senders.length;
      this.heading.textContent ||= junctionName({ intersection_id: page.intersection_id });
      this.error.textContent = this.truncated ? t('signalWindowLimited') : '';
      this.drawEpoch = '';
    } catch (error) {
      if (request !== this.request) return;
      this.loadedEnd = this.now();
      this.setReports([]);
      this.handleError(error);
    } finally {
      if (request === this.request) {
        this.polling = false;
        this.update();
      }
    }
  }

  private setReports(reports: SignalReport[]): void {
    this.reports = reports;
    const groups = new Set<number>();
    for (const report of reports) for (const state of report.groups) groups.add(state.group);
    this.reportedGroups = [...groups];
  }

  private async verifyArchive(): Promise<void> {
    const anchor = this.anchor;
    if (!anchor) return;
    const session = this.session;
    try {
      await this.requestSignals({ packet_id: String(anchor.packetId), index: anchor.index,
        start_us: anchor.received, end_us: anchor.received + 1, limit: 1 });
    } catch (error) {
      if (session !== this.session) return;
      this.setReports([]);
      this.baseLayout = undefined;
      this.setLayout();
      this.update();
      this.handleError(error);
    }
  }

  private handleError(error: unknown): void {
    const code = (error as { code?: string })?.code;
    if (code === 'unauthorized') { this.accessFailed(); return; }
    this.error.textContent = code === 'not_found' ? 'This packet has expired.' : errorText(error);
  }

  private remember(layout: IntersectionLayout): void {
    this.cache.set(layout.layout_key, layout);
    if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!);
  }

  private loadSource(source: LayoutSource): void {
    const key = `${source.packet_id}/${source.index}`;
    if (key === this.failedSource || this.loadingLayouts.has(key) || this.loadingLayouts.size >= 3) return;
    this.loadingLayouts.add(key);
    const session = this.session;
    void this.requestLayout(source.packet_id, source.index).then(({ layout }) => {
      if (this.session !== session) return;
      if (layout.layout_key === source.layout_key) this.remember(layout);
      else this.failedSource = key;
    }).catch(error => {
      if (this.session !== session) return;
      this.failedSource = key;
      this.handleError(error);
    }).finally(() => {
      if (this.session !== session) return;
      this.loadingLayouts.delete(key);
      this.update();
    });
  }

  private setLayout(layout?: IntersectionLayout): void {
    this.layout = layout;
    this.drawEpoch = '';
    this.phaseKey = '';
    this.facts.replaceChildren(...(layout ? [layoutFacts(layout, this.locale())] : []));
    this.map.setLanes(layout);
    const hasPaths = layout?.lanes.some(lane => lane.path.length) ?? false;
    this.mapButton.disabled = !hasPaths;
    if (!hasPaths || this.fit) this.changeView(!hasPaths);
    this.fit = !hasPaths;
  }

  private changeView(diagram: boolean): void {
    this.diagram.hidden = !diagram;
    this.map.root.hidden = diagram;
    this.mapButton.setAttribute('aria-pressed', String(!diagram));
    this.diagramButton.setAttribute('aria-pressed', String(diagram));
    if (diagram) this.map.unmount();
    else {
      this.map.mount();
      if (this.fit) this.map.fitLanes();
    }
  }

  private choose(selection?: Selection): void {
    this.selection = selection;
    this.phaseKey = '';
    this.drawEpoch = '';
    this.update();
  }

  private update(): void {
    if (!this.anchor || !this.dialog.open) return;
    this.scrub.max = String(Math.ceil((this.windowEnd - this.windowStart) / 1000));
    this.scrub.value = String(Math.floor((this.cursor - this.windowStart) / 1000));
    const time = this.formatTime(this.cursor);
    this.scrub.setAttribute('aria-valuetext', time);
    this.readout.textContent = `${this.live ? 'Live' : 'Archive'} · ${time}`;
    this.liveButton.disabled = this.live;
    this.play.textContent = this.playing ? 'Pause' : 'Play';
    this.earlier.disabled = this.live || this.windowStart <= (this.anchor.scope.start_us ?? 0);
    this.later.disabled = this.live || this.windowEnd >= Math.min(this.now(), this.anchor.scope.end_us ?? Infinity);
    const { latest, groups } = signalAt(this.reports, this.cursor, this.tie);
    const source = latest?.source;
    const matched = source ? this.cache.get(source.layout_key) : undefined;
    if (source && !matched) this.loadSource(source);
    const archivedMapAnchor = this.anchor.isMapem && this.tie === this.anchor.packetId && this.cursor === this.anchor.received;
    const layout = archivedMapAnchor ? this.baseLayout : matched ?? this.baseLayout;
    if (this.layout !== layout) {
      if (layout && this.selection && this.selection.type !== 'group' && this.selection.layoutKey !== layout.layout_key) {
        this.selection = undefined;
      }
      this.setLayout(layout);
    }
    this.source.textContent = latest ? [
      `SPATEM station ${latest.station_id} · packet ${latest.packet_id} · ${this.formatTime(latest.received_us)}`,
      source ? `MAPEM station ${source.station_id ?? 'unknown'} · packet ${source.packet_id}` : latest.reason,
      source && !matched ? 'Layout unavailable or loading' : null,
      groups.size ? null : 'No report at the cursor',
    ].filter(Boolean).join(' · ') : this.senderField.hidden || this.station != null ? 'No report at the cursor' : 'Choose a SPATEM sender to replay';
    this.reportControls.hidden = this.forecast.root.hidden = this.live;
    const suppressed = this.polling || this.seeking || this.station == null;
    this.previousReport.disabled = this.exhausted.has('previous');
    this.nextReport.disabled = this.exhausted.has('next');
    this.previousReport.setAttribute('aria-disabled', String(suppressed || this.previousReport.disabled));
    this.nextReport.setAttribute('aria-disabled', String(suppressed || this.nextReport.disabled));
    const compatible = Boolean(matched && source?.layout_key === layout?.layout_key);
    this.renderGroups(groups, compatible);
    if (!this.live) this.renderPrediction(compatible);
  }

  private renderPrediction(compatible: boolean): void {
    const anchor = this.anchor!;
    const candidate = predictionAt(this.reports, this.cursor, this.tie);
    const exact = candidate && String(candidate.packet_id) === String(this.tie) && candidate.received_us === this.cursor;
    const packet = this.truncated && !exact && this.lastContiguous && this.cursor >= this.lastContiguous.received_us ? undefined : candidate;
    const original = !anchor.isMapem && this.tie != null && String(this.tie) === String(anchor.packetId) &&
      (anchor.station == null || this.station === anchor.station);
    const report = original && (!packet || !packet.groups.length) ? this.originalSnapshot ?? packet : packet;
    const selection = this.selection;
    const links = compatible ? this.layout?.lanes.flatMap(lane => lane.connections) ?? [] : [];
    const movement = selection?.type === 'movement' && links.includes(selection.id)
      ? selection.id.signal_group : undefined;
    const laneGroups = selection?.type === 'lane' ? [...new Set(links.filter(link =>
      link.from_lane === selection.id || link.to_lane === selection.id).flatMap(link => link.signal_group == null ? [] : [link.signal_group]))] : [];
    const selected = selection?.type === 'group' ? Number(selection.id) : movement ?? (laneGroups.length === 1 ? laneGroups[0] : undefined);
    const gap = this.polling ? t('loading') : this.truncated ? this.error.textContent || t('signalTimelineGap')
      : this.error.textContent || t('signalPredictionGap');
    this.forecast.show(report, {
      time: this.formatTime, locale: this.locale(), selected,
      select: group => this.choose(selected === group && selection?.type === 'group' ? undefined : { type: 'group', id: group }),
    }, gap);
    // A selected lane can be linked to different movements. Expose all of their group choices.
    let choices = this.reportControls.querySelector<HTMLElement>('.prediction-lane-groups');
    if (!choices) {
      choices = element('div', { className: 'prediction-lane-groups toolbar' });
      this.reportControls.append(choices);
    }
    const key = laneGroups.length > 1 ? laneGroups.join('/') : '';
    if (choices.dataset.groups === key) return;
    choices.dataset.groups = key;
    choices.replaceChildren(...(key ? [element('span', { text: t('signalGroupChoice') }), ...laneGroups.map(group =>
      button(groupName(group), () => this.choose({ type: 'group', id: group }), 'quiet'))] : []));
  }

  private renderGroups(phases: Map<number, string>, compatible: boolean): void {
    const selected = this.selection;
    const focused = (this.dialog.getRootNode() as ShadowRoot).activeElement;
    const layout = this.layout;
    const links = layout?.lanes.flatMap(lane => lane.connections) ?? [];
    const groupIds = [...new Set([...links.map(link => link.signal_group),
      ...this.reportedGroups])]
      .filter((group): group is number => group != null && group > 0 && group < 255).sort((a, b) => a - b);
    const group = selected?.type === 'group' ? Number(selected.id) : groupIds[0];
    const keys = groupIds.join(',');
    if (this.groups.dataset.keys !== keys) {
      this.groups.replaceChildren(...select([['', 'All'], ...groupIds.map(id => [String(id), groupName(id)] as [string, string])]).children);
      this.groups.dataset.keys = keys;
    }
    this.groups.value = selected?.type === 'group' ? String(selected.id) : '';
    const phaseKey = JSON.stringify([compatible, [...phases]]);
    if (phaseKey !== this.phaseKey) {
      this.phaseKey = phaseKey;
      this.signals.replaceChildren(...[...new Set([...groupIds, ...phases.keys()])].map(id => {
        const phase = phases.get(id);
        const info = phase ? signalPhase(phase) : undefined;
        return element('span', { className: info ? `signal-state signal-${info.category}` : 'chip',
          text: `${groupName(id)} · ${info?.label ?? 'No report'}` });
      }));
    }
    const progress = (at: number) => 100 * (at - this.windowStart) / Math.max(1, this.windowEnd - this.windowStart);
    this.phaseTrack.style.setProperty('--timeline-cursor', `${Math.min(100, progress(this.cursor))}%`);
    const epoch = `${group}/${this.reports.at(-1)?.packet_id}/${this.windowStart}/${this.windowEnd}`;
    if (this.phaseTrack.dataset.epoch !== epoch) {
      this.trackLabel.textContent = group == null ? 'No signal groups in this window' : `Phase history · ${groupName(group)}`;
      this.phaseTrack.dataset.epoch = epoch;
      const samples: Sample[] = [];
      let segmentStart = 0;
      for (const [index, report] of this.reports.entries()) {
        const previous = this.reports[index - 1];
        if (previous && (previous.source?.layout_key !== report.source?.layout_key || previous.revision !== report.revision || previous.reason !== report.reason)) {
          for (const sample of samples.slice(segmentStart)) sample.until = report.received_us;
          segmentStart = samples.length;
        }
        const phase = report.groups.find(state => state.group === group)?.phase;
        if (phase) samples.push({ at: report.received_us, phase });
      }
      this.phaseTrack.replaceChildren(...phaseSegments(samples, this.windowStart, this.windowEnd).map(segment => {
        const info = signalPhase(segment.phase);
        const span = element('span', { className: `timeline-segment signal-${info.category}`, title: info.label });
        span.style.insetInlineStart = `${progress(segment.start)}%`;
        span.style.width = `${progress(segment.end) - progress(segment.start)}%`;
        return span;
      }));
      this.phaseTrack.setAttribute('aria-label', group == null ? 'No signal groups' : groupName(group));
    }
    const display = `${phaseKey}/${groupIds.join(',')}`;
    if (this.drawEpoch === display) return;
    this.drawEpoch = display;
    const highlight = (link: LaneConnection) => selected?.type === 'movement' ? link === selected.id
      : selected?.type === 'group' ? link.signal_group === selected.id
      : selected?.type === 'lane' ? link.from_lane === selected.id || link.to_lane === selected.id : false;
    const phase = (link: LaneConnection) => compatible && link.signal_group != null && link.signal_group > 0 && link.signal_group < 255
      ? phases.get(link.signal_group) : undefined;
    this.map.setLanes(layout, link => ({
      category: phase(link) ? signalPhase(phase(link)!).category : undefined,
      permissive: phase(link)?.startsWith('permissive'), selected: highlight(link),
    }), selected?.type === 'lane' ? Number(selected.id) : undefined);
    const connection = (link: LaneConnection, index: number, prefix: string) => {
      const selectedMovement = highlight(link);
      const state = phase(link);
      const info = state ? signalPhase(state) : undefined;
      const action = button(`Lane ${link.from_lane} → ${targetName(link)} · ${groupName(link.signal_group)}`,
        () => this.choose({ type: 'movement', id: link, layoutKey: layout?.layout_key }), 'quiet');
      if (prefix === 'diagram') {
        action.classList.add('diagram-link');
        const label = action.textContent!;
        const arrow = element('span', { text: '→', className: info ? `signal-state signal-${info.category}` : '' });
        arrow.setAttribute('aria-hidden', 'true');
        action.setAttribute('aria-label', label);
        action.replaceChildren(element('span', { text: `Lane ${link.from_lane}` }), arrow, element('span', { text: targetName(link) }),
          element('small', { text: groupName(link.signal_group) }));
      }
      action.dataset.movement = `${prefix}/${index}`;
      action.setAttribute('aria-pressed', String(selectedMovement));
      return element('li', { className: selectedMovement ? 'junction-active' : '' }, action,
        element('span', { className: info ? `signal-state signal-${info.category}` : 'form-note', text: info?.label ?? 'No linked phase' }),
        link.maneuvers.length ? element('small', { text: link.maneuvers.join(', ') }) : null);
    };
    this.lanes.replaceChildren(...(layout?.lanes.map((lane, index) => {
      const action = button(laneName(lane), () => this.choose({ type: 'lane', id: lane.lane_id, layoutKey: layout.layout_key }), 'quiet');
      action.dataset.movement = `lane/${index}`;
      action.setAttribute('aria-pressed', String(selected?.type === 'lane' && selected.id === lane.lane_id));
      return element('section', {}, action, element('p', { className: 'form-note', text: laneNotes(lane) }),
        lane.connections.length ? element('ul', {}, ...lane.connections.map((link, ordinal) => connection(link, ordinal, `table/${index}`)))
          : element('p', { className: 'form-note', text: 'No connections reported' }));
    }) ?? [element('p', { text: 'No matched MAPEM layout is available.' })]));
    this.diagram.replaceChildren(element('p', { className: 'form-note', text: 'Schematic connections · source lane → destination lane' }),
      links.length ? element('ul', {}, ...links.map((link, index) => connection(link, index, 'diagram'))) :
        element('p', { text: layout ? 'No connections reported' : 'No matched MAPEM layout is available.' }));
    if (focused instanceof HTMLElement && focused.dataset.movement) {
      [...this.dialog.querySelectorAll<HTMLButtonElement>('[data-movement]')].find(button =>
        button.dataset.movement === focused.dataset.movement)?.focus({ preventScroll: true });
    }
  }
}
