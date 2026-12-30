import { Cursor, Destination, Filters, Group, Hass, Id, Observation, Packet, Page, Settings, Station, Status, Tab } from './contracts';
import { button, element, input, labeled, select } from './dom';
import { duration, errorText, identifier, localInput, localTime, messageTypes } from './format';
import { ExportFormat, packetView } from './inspector';
import { TrafficMap } from './map';
import { settingsView } from './settings-view';
import { enumText, t } from './strings';
import css from './styles.css';

const PAGE = 45;
const MAX_SELECT = 100;
const TABS: Tab[] = ['map', 'messages', 'stations', 'settings'];
const ranges = [['live', t('live')], ['last15', t('last15')], ['lastHour', t('lastHour')], ['lastDay', t('lastDay')], ['lastWeek', t('lastWeek')], ['custom', t('custom')]] as [string, string][];
const minutes: Record<string, number> = { live: 60, last15: 15, lastHour: 60, lastDay: 1440, lastWeek: 10080 };
const states = ['pending', 'complete', 'partial', 'unsupported', 'malformed'];
const securities = ['signed_unverified', 'unsigned', 'indeterminate', 'unsupported'];

function stateControl(keys: string[], selected?: string): HTMLSelectElement {
  return select([['', t('all')], ...keys.map((key): [string, string] => [key, enumText(key)])], selected);
}

class ItsG5Panel extends HTMLElement {
  private readonly root = this.attachShadow({ mode: 'open' });
  private readonly frame = element('div', { className: 'frame' });
  private readonly menu = button('☰', () => this.dispatchEvent(new CustomEvent('hass-toggle-menu', { bubbles: true, composed: true })), 'menu');
  private readonly recording = element('span', { className: 'recording', text: t('waiting') });
  private readonly navigation = element('nav', { className: 'navigation' });
  private readonly warnings = element('div');
  private readonly filterArea = element('section', { className: 'filter-area' });
  private readonly content = element('main');
  private readonly list = element('div', { className: 'results' });
  private readonly selection = element('div', { className: 'selection toolbar' });
  private readonly mapChoices = element('div', { className: 'map-choices' });
  private readonly resultStatus = element('p', { className: 'form-note result-note' });
  private readonly map = new TrafficMap(() => this.scheduleMap(), points => this.explore(points),
    async (path, signal) => this.hassState!.fetchWithAuth(path, { signal }));
  private readonly inspector = element('dialog', { className: 'inspector' });
  private readonly inspectorTitle = element('h2');
  private readonly inspectorBody = element('div', { className: 'inspector-body' });
  private readonly selected = new Set<string>();
  private readonly openGroups = new Set<string>();
  private readonly tabButtons = new Map<Tab, HTMLButtonElement>();
  private readonly onVisibility = () => this.visibilityChanged();
  private readonly onLocation = () => this.openFromLocation();
  private readonly visibilityObserver = new IntersectionObserver(entries => {
    this.onScreen = entries[0]?.isIntersecting ?? false;
    this.visibilityChanged();
  });
  private status?: Status;
  private hassState?: Hass;
  private tab: Tab = 'map';
  private mode: 'latest' | 'observations' = 'latest';
  private range = 'live';
  private customStart = '';
  private customEnd = '';
  private filters: Filters = {};
  private grouped = true;
  private paused = false;
  private paged = false;
  private listExpanded = true;
  private onScreen = false;
  private rows: (Packet | Group | Station)[] = [];
  private cursor?: Cursor | null;
  private querySequence = 0;
  private mapSequence = 0;
  private packetSequence = 0;
  private timer?: number;
  private mapTimer?: number;
  private unsubscribe?: () => Promise<void> | void;
  private subscribing = false;
  private packetId?: string;
  private returnFocus?: HTMLElement;

  constructor() {
    super();
    const style = element('style', { text: css });
    this.menu.setAttribute('aria-label', t('haMenu'));
    this.menu.hidden = true;
    const top = element('header', {}, element('div', { className: 'brand' }, this.menu, element('h1', { text: t('title') })), this.recording);
    this.navigation.setAttribute('aria-label', t('title'));
    for (const tab of TABS) {
      const choice = button(t(tab), () => this.switchTab(tab));
      this.tabButtons.set(tab, choice);
      this.navigation.append(choice);
    }
    this.resultStatus.setAttribute('role', 'status');
    this.warnings.setAttribute('aria-live', 'polite');
    this.inspectorTitle.id = 'packet-title';
    this.inspector.setAttribute('aria-labelledby', this.inspectorTitle.id);
    const close = button('×', () => this.closeInspector(), 'close');
    close.setAttribute('aria-label', t('close'));
    this.inspector.append(element('div', { className: 'inspector-head' }, this.inspectorTitle, close), this.inspectorBody);
    this.inspector.addEventListener('cancel', event => { event.preventDefault(); this.closeInspector(); });
    this.frame.append(top, this.navigation, this.warnings, this.filterArea, this.content, this.inspector);
    this.root.append(style, this.frame);
    this.buildTab();
  }

  set narrow(flag: boolean) { this.menu.hidden = !flag; }

  set hass(hass: Hass) {
    const first = !this.hassState;
    const changed = this.hassState?.connection !== hass.connection;
    this.hassState = hass;
    this.map.setHome(hass.config?.latitude, hass.config?.longitude);
    const themeMode = hass.themes == null ? null : hass.themes.darkMode ? 'dark' : 'light';
    if (themeMode !== this.getAttribute('theme-mode')) {
      if (themeMode) this.setAttribute('theme-mode', themeMode);
      else this.removeAttribute('theme-mode');
    }
    if (changed) this.stopSubscription();
    if (first || changed) this.visibilityChanged();
  }

  connectedCallback(): void {
    if (this.tab === 'map') this.map.mount();
    this.visibilityObserver.observe(this);
    window.addEventListener('popstate', this.onLocation);
    window.addEventListener('location-changed', this.onLocation);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  disconnectedCallback(): void {
    this.visibilityObserver.disconnect();
    this.onScreen = false;
    this.map.unmount();
    window.removeEventListener('popstate', this.onLocation);
    window.removeEventListener('location-changed', this.onLocation);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.visibilityChanged();
  }

  private get visible(): boolean { return Boolean(this.hassState && this.isConnected && this.onScreen && !document.hidden); }
  private get canRefresh(): boolean { return this.range === 'live' && !this.paused && !this.paged && !this.openGroups.size && !this.packetId; }

  private call<T>(name: string, request: Record<string, unknown> = {}): Promise<T> {
    return this.hassState?.callWS<T>({ type: `its_g5/${name}`, ...request }) ?? Promise.reject(Error(t('failed')));
  }

  private time(value?: number | null): string { return localTime(value, this.hassState?.language, this.hassState?.config?.time_zone); }
  private date(value: string): number | undefined { return localInput(value, this.hassState?.config?.time_zone); }
  private receiver(id: string): string { return this.status?.settings?.receiver_names?.[id] ?? id; }
  private async destinations(): Promise<Destination[]> { return (await this.call<Page<Destination>>('destinations')).items; }

  private visibilityChanged(): void {
    if (!this.visible) {
      this.stopSubscription();
      clearTimeout(this.timer);
      clearTimeout(this.mapTimer);
      this.timer = undefined;
      this.mapTimer = undefined;
      return;
    }
    void this.subscribe();
    void this.loadStatus();
    if (this.canRefresh || !this.rows.length) void this.refresh();
    if (this.tab === 'map') this.map.mount();
    this.openFromLocation();
  }

  private async subscribe(): Promise<void> {
    const connection = this.hassState?.connection;
    if (!connection || this.unsubscribe || this.subscribing) return;
    this.subscribing = true;
    try {
      const stop = await connection.subscribeMessage(event => {
        if (!this.visible || this.timer !== undefined) return;
        this.timer = window.setTimeout(() => {
          this.timer = undefined;
          if (event.kind === 'status' || this.tab === 'settings') void this.loadStatus();
          if (this.canRefresh && this.tab !== 'settings') void this.refresh();
        }, 800);
      }, { type: 'its_g5/subscribe' });
      if (this.visible && this.hassState?.connection === connection) this.unsubscribe = stop;
      else await stop();
    } catch { /* Read requests have their own error feedback. */ }
    finally { this.subscribing = false; }
  }

  private stopSubscription(): void {
    if (!this.unsubscribe) return;
    void Promise.resolve(this.unsubscribe()).catch(() => undefined);
    this.unsubscribe = undefined;
  }

  private switchTab(tab: Tab): void {
    this.tab = tab;
    this.paged = false;
    this.openGroups.clear();
    this.rows = [];
    this.cursor = undefined;
    this.querySequence++;
    this.mapSequence++;
    if (tab !== 'map') this.map.unmount();
    this.buildTab();
    void this.refresh();
  }

  private buildTab(): void {
    for (const [tab, control] of this.tabButtons) control.setAttribute('aria-current', tab === this.tab ? 'page' : 'false');
    this.filterArea.hidden = this.tab === 'settings';
    if (this.tab !== 'settings') this.buildFilters();
    this.content.replaceChildren();
    this.mapChoices.replaceChildren();
    this.resultStatus.textContent = '';
    if (this.tab === 'settings') {
      this.buildSettings();
      return;
    }
    if (this.tab === 'map') {
      const latest = button(t('latest'), () => this.switchMode('latest'));
      latest.setAttribute('aria-pressed', String(this.mode === 'latest'));
      const observations = button(t('observations'), () => this.switchMode('observations'));
      observations.setAttribute('aria-pressed', String(this.mode === 'observations'));
      const legend = element('div', { className: 'legend' }, ...([
        ['station', '●', t('stationPosition')], ['event', '◆', t('event')], ['infrastructure', '■', t('infrastructure')], ['derived', '◇', t('derived')],
      ]).map(([kind, symbol, label]) => element('span', {}, element('span', { className: `key ${kind}`, text: symbol }), label)));
      this.content.append(element('section', { className: 'card map-card' }, element('div', { className: 'bar' }, element('h2', { text: t('map') }), element('div', { className: 'segments' }, latest, observations)), this.map.root, legend), this.mapChoices);
      this.map.mount();
    }
    const name = this.tab === 'stations' ? t('stations') : t('messages');
    const toggleList = button(this.listExpanded ? t('hideMessages') : t('showMessages'), () => {
      this.listExpanded = !this.listExpanded;
      this.list.hidden = !this.listExpanded;
      toggleList.textContent = this.listExpanded ? t('hideMessages') : t('showMessages');
      toggleList.setAttribute('aria-expanded', String(this.listExpanded));
    });
    toggleList.setAttribute('aria-expanded', String(this.listExpanded));
    const grouped = button(t('groups'), () => this.switchGrouping(true));
    grouped.setAttribute('aria-pressed', String(this.grouped));
    const individual = button(t('packets'), () => this.switchGrouping(false));
    individual.setAttribute('aria-pressed', String(!this.grouped));
    const pause = button(this.paused ? t('resume') : t('pause'), () => {
      this.paused = !this.paused;
      pause.setAttribute('aria-pressed', String(this.paused));
      pause.textContent = this.paused ? t('resume') : t('pause');
      if (!this.paused) void this.reload();
    });
    pause.setAttribute('aria-pressed', String(this.paused));
    this.list.hidden = this.tab === 'map' && !this.listExpanded;
    const actions = element('div', { className: 'toolbar' }, this.tab === 'map' ? toggleList : null,
      this.tab !== 'stations' ? element('div', { className: 'segments' }, grouped, individual) : null, pause, button(t('refresh'), () => { void this.reload(); }));
    this.content.append(element('section', { className: 'card list-card' }, element('div', { className: 'bar' }, element('h2', { text: name }), actions), this.selection, this.resultStatus, this.list));
    this.renderRows();
  }

  private switchGrouping(grouped: boolean): void {
    if (this.grouped === grouped) return;
    this.grouped = grouped;
    this.switchTab(this.tab);
  }

  private switchMode(mode: 'latest' | 'observations'): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.switchTab(this.tab);
  }

  private buildFilters(): void {
    const period = select(ranges, this.range);
    const start = input('datetime-local', this.customStart);
    const end = input('datetime-local', this.customEnd);
    const times = element('div', { className: 'form-grid custom-range' }, labeled(t('start'), start), labeled(t('end'), end));
    const receiverIds = (this.status?.receivers ?? []).map(row => row.id);
    if (this.filters.receiver && !receiverIds.includes(this.filters.receiver)) receiverIds.push(this.filters.receiver);
    const receivers = select([['', t('all')], ...receiverIds.map((id): [string, string] => [id, this.receiver(id)])], this.filters.receiver);
    receivers.dataset.receivers = '';
    const types = stateControl(messageTypes, this.filters.message_type);
    const station = input('number', String(this.filters.station_id ?? ''), { min: '0', max: '4294967295' });
    const intersection = input('number', String(this.filters.intersection_id ?? ''), { min: '0', max: '65535' });
    const security = stateControl(securities, this.filters.security);
    const state = stateControl(states, this.filters.state);
    const search = input('search', this.filters.search ?? '', { maxlength: '200' });
    const info = element('p', { className: 'form-note' });
    info.setAttribute('role', 'status');
    const advanced = element('details', { className: 'advanced' }, element('summary', { text: t('filter') }), element('div', { className: 'form-grid' },
      labeled(t('receiver'), receivers), labeled(t('type'), types), labeled(t('station'), station), labeled(t('intersection'), intersection), labeled(t('security'), security), labeled(t('state'), state)));
    advanced.open = !!(this.filters.receiver || this.filters.message_type || this.filters.station_id != null || this.filters.intersection_id != null || this.filters.security || this.filters.state);
    const apply = element('button', { text: t('apply'), className: 'primary' });
    apply.type = 'submit';
    const form = element('form', { className: 'filters' }, element('div', { className: 'filter-main' }, labeled(t('received'), period), labeled(t('search'), search),
      element('div', { className: 'toolbar' }, apply, button(t('clear'), () => this.clearFilters()))), times, advanced, info);
    const showTime = () => { times.hidden = period.value !== 'custom'; start.required = !times.hidden; end.required = !times.hidden; };
    period.addEventListener('change', showTime);
    showTime();
    form.addEventListener('submit', event => {
      event.preventDefault();
      try {
        const values: Filters = {};
        if (receivers.value) values.receiver = receivers.value;
        if (types.value) values.message_type = types.value;
        if (station.value) values.station_id = identifier(station.value);
        if (intersection.value) values.intersection_id = identifier(intersection.value);
        if (security.value) values.security = security.value;
        if (state.value) values.state = state.value;
        if (search.value.trim()) values.search = search.value.trim();
        if (period.value === 'custom') {
          const from = this.date(start.value), until = this.date(end.value);
          if (from == null || until == null || from >= until) throw Error(t('badRange'));
          values.start_us = from;
          values.end_us = until;
        } else if (period.value !== 'live') {
          values.end_us = Date.now() * 1000;
          values.start_us = values.end_us - minutes[period.value] * 60_000_000;
        }
        this.range = period.value;
        this.customStart = start.value;
        this.customEnd = end.value;
        this.filters = values;
        this.map.fitNextResult();
        this.mapChoices.replaceChildren();
        info.textContent = '';
        void this.reload();
      } catch (error) { info.textContent = errorText(error); }
    });
    this.filterArea.replaceChildren(form);
  }

  private clearFilters(): void {
    this.filters = {};
    this.range = 'live';
    this.customStart = '';
    this.customEnd = '';
    this.map.fitNextResult();
    this.buildFilters();
    void this.reload();
  }

  private effectiveFilters(): Filters {
    if (this.range !== 'live') return this.filters;
    return { ...this.filters, start_us: Date.now() * 1000 - minutes.live * 60_000_000 };
  }

  private async reload(): Promise<void> {
    this.paged = false;
    this.openGroups.clear();
    await this.refresh();
  }

  private async refresh(): Promise<void> {
    if (!this.visible) return;
    if (this.tab === 'settings') {
      await this.loadStatus(true);
      return;
    }
    await Promise.all([this.loadRows(), this.tab === 'map' ? this.loadMap() : Promise.resolve()]);
  }

  private async loadStatus(rebuild = false): Promise<void> {
    if (!this.visible) return;
    try {
      const status = await this.call<Status>('status');
      this.applyStatus(status);
      if (this.tab === 'settings' && (rebuild || !this.content.querySelector('.settings-grid'))) this.buildSettings();
    } catch (error) {
      if (this.tab === 'settings') this.content.replaceChildren(this.loadError(error, () => { void this.loadStatus(true); }));
    }
  }

  private applyStatus(status: Status): void {
    this.status = status;
    this.recording.textContent = status.recording === true ? t('recording') : status.recording === false ? t('paused') : String(status.recording ?? t('waiting'));
    this.recording.classList.toggle('active', status.recording === true);
    this.warnings.replaceChildren(...(status.warnings ?? []).map(warning => element('p', { className: 'warning', text: warning })));
    this.map.configure(status.settings ?? {});
    const receivers = this.filterArea.querySelector<HTMLSelectElement>('select[data-receivers]');
    if (receivers) {
      const previous = receivers.value;
      for (const row of status.receivers ?? []) {
        const option = Array.from(receivers.options).find(item => item.value === row.id);
        if (option) option.textContent = this.receiver(row.id);
        else receivers.add(new Option(this.receiver(row.id), row.id));
      }
      receivers.value = previous;
    }
  }

  private buildSettings(): void {
    if (!this.status) { this.content.replaceChildren(element('p', { text: t('loading') })); return; }
    this.content.replaceChildren(settingsView(this.status, {
      time: value => this.time(value), date: value => this.date(value),
      configure: async (settings: Settings) => { const updated = await this.call<Status>('configure', { settings }); this.applyStatus(updated); return updated; },
      destinations: () => this.destinations(), deleteRange: (start, end, confirm, previewToken) => this.call('delete', {
        start_us: start, end_us: end, confirm, ...(previewToken ? { preview_token: previewToken } : {}),
      }), refresh: () => { if (this.tab !== 'settings') void this.reload(); },
    }));
  }

  private async loadRows(cursor?: Cursor): Promise<void> {
    const serial = ++this.querySequence;
    const method = this.tab === 'stations' ? 'stations' : this.grouped ? 'groups' : 'list';
    try {
      const result = await this.call<Page<Packet | Group | Station>>(method, { filters: this.effectiveFilters(), limit: PAGE, cursor });
      if (serial !== this.querySequence) return;
      this.rows = cursor ? [...this.rows, ...result.items] : result.items;
      this.cursor = result.cursor;
      this.resultStatus.textContent = '';
      this.renderRows();
    } catch (error) {
      if (serial !== this.querySequence) return;
      this.resultStatus.replaceChildren(this.loadError(error, () => { void this.loadRows(cursor); }));
      if (!cursor) this.list.replaceChildren();
    }
  }

  private loadError(error: unknown, retry: () => void): HTMLElement {
    return element('span', { className: 'request-error' }, element('span', { className: 'error', text: errorText(error) }), button(t('retry'), retry));
  }

  private scheduleMap(): void {
    this.mapSequence++;
    clearTimeout(this.mapTimer);
    this.mapTimer = window.setTimeout(() => {
      this.mapTimer = undefined;
      if (this.tab === 'map' && this.visible) void this.loadMap();
    }, 350);
  }

  private async loadMap(): Promise<void> {
    const serial = ++this.mapSequence;
    try {
      const result = await this.call<Page<Observation>>('map', { filters: this.effectiveFilters(), limit: 500, mode: this.mode, bounds: this.map.bounds() });
      if (serial === this.mapSequence) this.map.update(result.items, this.mode === 'observations', Boolean(result.truncated));
    } catch (error) {
      if (serial === this.mapSequence) this.mapChoices.replaceChildren(this.loadError(error, () => { void this.loadMap(); }));
    }
  }

  private explore(points: Observation[]): void {
    const heading = points.length > 1 ? t('cluster', { count: points.length }) : t('inView');
    const pick = element('section', { className: 'card pick' }, element('h2', { text: heading }));
    for (const point of points.slice(0, 100)) {
      const provenance = point.derived ? t('derived') : point.role === 'event' ? t('event') : point.role === 'intersection' ? t('infrastructure') : t('stationPosition');
      const description = [point.message_type, this.receiver(point.receiver), provenance, duration(point.received_us, this.hassState?.language)].filter(Boolean).join(' · ');
      const row = element('div', { className: 'pick-row' }, element('span', { text: description }), button(t('open'), () => this.openPacket(point.packet_id)));
      if (point.source_packet_id != null && point.derived) row.append(button(t('packet', { id: point.source_packet_id }), () => this.openPacket(point.source_packet_id!)));
      if (point.station_id != null || point.intersection_id != null) row.append(button(t('stationMessages'), () => {
        this.filters = { start_us: this.filters.start_us, end_us: this.filters.end_us, receiver: point.receiver,
          ...(point.intersection_id != null ? { intersection_id: point.intersection_id } : { station_id: point.station_id! }) };
        this.switchTab('messages');
      }));
      pick.append(row);
    }
    this.mapChoices.replaceChildren(pick);
    const first = pick.querySelector('button');
    first?.focus({ preventScroll: true });
    pick.scrollIntoView({ block: 'nearest' });
  }

  private renderRows(): void {
    this.renderSelection();
    if (!this.rows.length) {
      this.list.replaceChildren(element('p', { className: 'empty', text: this.tab === 'stations' ? t('noStations') : t('empty') }));
      return;
    }
    const entries = this.rows.map(row => this.tab === 'stations' ? this.stationRow(row as Station) : this.grouped && row.station_id != null ? this.groupRow(row as Group) : this.packetRow(row));
    const more = this.cursor;
    if (more) {
      const next = button(t('more'), () => {
        next.disabled = true;
        this.paged = true;
        void this.loadRows(more).finally(() => { next.disabled = false; });
      });
      entries.push(element('div', { className: 'more' }, next));
    }
    this.list.replaceChildren(...entries);
  }

  private packetRow(packet: Packet): HTMLElement {
    const id = String(packet.id);
    const choose = input('checkbox');
    choose.checked = this.selected.has(id);
    choose.setAttribute('aria-label', `${t('selectExport')} ${id}`);
    choose.addEventListener('change', () => {
      this.resultStatus.textContent = '';
      if (choose.checked && this.selected.size >= MAX_SELECT) {
        choose.checked = false;
        this.resultStatus.textContent = t('selectionLimit');
      } else if (choose.checked) this.selected.add(id);
      else this.selected.delete(id);
      this.renderSelection();
    });
    const label = packet.station_id == null ? t('unknownSender') : `${t('station')} ${packet.station_id}`;
    const inspect = button(t('open'), () => this.openPacket(packet.id), 'quiet');
    inspect.setAttribute('aria-label', `${t('open')} ${id}`);
    return element('article', { className: 'packet-row' }, choose, element('span', { className: 'packet-type', text: packet.message_type || t('unknown') }),
      element('div', { className: 'row-body' }, element('strong', { text: packet.summary || label }), element('p', { text: `${this.receiver(packet.receiver)} · ${label} · ${this.time(packet.received_us)}` })),
      element('span', { className: 'chip', text: enumText(packet.state) }), inspect);
  }

  private renderSelection(): void {
    if (!this.selected.size || this.tab === 'stations') { this.selection.replaceChildren(); return; }
    const exportButton = button(t('exportPcap'), () => {
      exportButton.disabled = true;
      this.download([...this.selected], 'pcap').catch(error => { this.resultStatus.textContent = `${errorText(error)} ${t('pcapUnavailable')}`; })
        .finally(() => { exportButton.disabled = false; });
    });
    this.selection.replaceChildren(element('span', { text: t('selected', { count: this.selected.size }) }), exportButton,
      button(t('clearSelection'), () => {
        this.selected.clear();
        this.list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(control => { control.checked = false; });
        this.renderSelection();
      }));
  }

  private stationRow(row: Station): HTMLElement {
    const filter = (tab: 'messages' | 'map') => {
      this.filters = { start_us: this.filters.start_us, end_us: this.filters.end_us, station_id: row.station_id ?? undefined, receiver: row.receiver };
      this.map.fitNextResult();
      this.switchTab(tab);
    };
    return element('article', { className: 'station-row' }, element('div', {},
      element('strong', { text: `${t('station')} ${row.station_id ?? t('unknown')}` }),
      element('p', { text: `${this.receiver(row.receiver)} · ${row.message_types?.join(', ') || t('unknown')} · ${t('count')} ${row.count}` }),
      element('p', { text: t('dateTime', { start: this.time(row.first_received_us), end: this.time(row.last_received_us) }) }),
      row.position ? element('p', { text: `${t('lastPosition')} · ${row.position.latitude.toFixed(5)}, ${row.position.longitude.toFixed(5)}` }) : null),
      element('div', { className: 'toolbar' }, button(t('stationMessages'), () => filter('messages')), button(t('mapStation'), () => filter('map'))));
  }

  private groupRow(row: Group): HTMLElement {
    const key = JSON.stringify([row.receiver, row.station_id, row.message_type]);
    const label = `${this.receiver(row.receiver)} · ${t('station')} ${row.station_id}`;
    const head = element('div', { className: 'group-head' }, element('span', { className: 'packet-type', text: row.message_type || t('unknown') }),
      element('div', { className: 'row-body' }, element('strong', { text: label }), element('p', { text: row.summary || '' }),
        element('p', { text: t('dateTime', { start: this.time(row.first_received_us), end: this.time(row.last_received_us) }) })),
      element('span', { className: 'chip', text: `${t('count')} ${row.count}` }));
    const expansion = element('div', { className: 'group-expansion' });
    const show = button(t('showGroup'), () => {
      const shown = this.openGroups.has(key);
      if (shown) this.openGroups.delete(key);
      else this.openGroups.add(key);
      sync();
      if (!shown && !expansion.childElementCount) void load();
    });
    show.setAttribute('aria-label', `${t('showGroup')} ${row.message_type || t('unknown')} ${row.station_id}`);
    const sync = () => {
      const shown = this.openGroups.has(key);
      expansion.hidden = !shown;
      show.setAttribute('aria-expanded', String(shown));
      show.textContent = shown ? t('hideGroup') : t('showGroup');
    };
    const load = async (cursor?: Cursor) => {
      if (!cursor) expansion.replaceChildren(element('p', { text: t('loading') }));
      try {
        const restriction = { ...this.effectiveFilters(), receiver: row.receiver, station_id: row.station_id, message_type: row.message_type ?? undefined };
        const result = await this.call<Page<Packet>>('list', { filters: restriction, limit: PAGE, cursor });
        if (!cursor) expansion.replaceChildren();
        expansion.append(...result.items.map(packet => this.packetRow(packet)));
        const next = result.cursor;
        if (next) {
          const more = button(t('more'), () => { more.remove(); void load(next); });
          expansion.append(more);
        }
      } catch (error) { expansion.replaceChildren(this.loadError(error, () => { void load(cursor); })); }
    };
    sync();
    if (this.openGroups.has(key)) void load();
    head.append(show, button(t('open'), () => this.openPacket(row.id), 'quiet'));
    return element('article', { className: 'group-row' }, head, expansion);
  }

  private locationPacket(): string | undefined {
    const url = new URL(location.href);
    const candidate = url.pathname.match(/\/packet\/(\d{1,19})\/?$/)?.[1] ?? url.searchParams.get('packet');
    return candidate && /^\d{1,19}$/.test(candidate) ? candidate : undefined;
  }

  private packetLink(id?: Id): URL {
    const url = new URL(location.href);
    const base = url.pathname.replace(/\/packet\/\d{1,19}\/?$/, '').replace(/\/$/, '');
    url.pathname = id == null ? base || '/its-g5' : `${base || '/its-g5'}/packet/${id}`;
    url.searchParams.delete('packet');
    return url;
  }

  private openFromLocation(): void {
    if (!this.visible) return;
    const id = this.locationPacket();
    if (id && id !== this.packetId) this.openPacket(id, false);
    if (!id && this.packetId) this.closeInspector(false);
  }

  private openPacket(id: Id, updateUrl = true): void {
    if (!this.packetId) this.returnFocus = this.root.activeElement instanceof HTMLElement ? this.root.activeElement : undefined;
    if (updateUrl) window.history.replaceState(window.history.state, '', this.packetLink(id));
    this.packetId = String(id);
    this.inspectorTitle.textContent = t('packet', { id });
    this.inspectorBody.replaceChildren(element('p', { text: t('loading') }));
    if (!this.inspector.open) this.inspector.showModal();
    const serial = ++this.packetSequence;
    this.call<Packet>('detail', { packet_id: String(id) }).then(packet => {
      if (serial !== this.packetSequence) return;
      if (!packet) { this.inspectorBody.replaceChildren(element('p', { text: t('expired') })); return; }
      this.inspectorBody.replaceChildren(packetView(packet, {
        time: value => this.time(value), receiver: receiver => this.receiver(receiver), download: (ids, format) => this.download(ids, format),
        destinations: () => this.destinations(), notify: (packetId, destination) => this.call('notify', { packet_id: String(packetId), destination }),
        link: packetId => this.packetLink(packetId),
      }));
    }, error => {
      if (serial !== this.packetSequence) return;
      if (error?.code === 'not_found') this.inspectorBody.replaceChildren(element('p', { className: 'empty', text: t('expired') }));
      else this.inspectorBody.replaceChildren(this.loadError(error, () => this.openPacket(id, false)));
    });
  }

  private closeInspector(updateUrl = true): void {
    if (updateUrl) window.history.replaceState(window.history.state, '', this.packetLink());
    this.packetId = undefined;
    this.packetSequence++;
    this.inspector.close();
    this.returnFocus?.focus();
  }

  private async download(ids: Id[], format: ExportFormat): Promise<void> {
    const ticket = await this.call<{ url: string; filename: string }>('download', { packet_ids: ids.map(String), format });
    const url = new URL(ticket.url, location.origin);
    if (url.origin !== location.origin) throw Error(t('invalidResponse'));
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw Error((await response.text()).slice(0, 200) || t('failed'));
    const link = element('a');
    link.href = URL.createObjectURL(await response.blob());
    link.download = ticket.filename;
    this.root.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  }
}

if (!customElements.get('its-g5-panel')) customElements.define('its-g5-panel', ItsG5Panel);
