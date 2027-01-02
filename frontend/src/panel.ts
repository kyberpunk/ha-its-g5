import { CamTrail, CamTrailPage, Cursor, Destination, Filters, Group, Hass, Id, LayoutReport, MapPage, Observation, Packet, Page, Settings, SignalWindow, Station, Status, Tab } from './contracts';
import { button, details, element, input, labeled, select } from './dom';
import { duration, errorText, identifier, localInput, localTime, messageTypes } from './format';
import { ExportFormat, packetView } from './inspector';
import { markerIcon, pairedLabel, reportGlyph } from './map-markers';
import { IntersectionExplorer } from './intersection-explorer';
import { junctionCounts, junctionName } from './intersection-layout';
import { TrafficMap } from './map';
import { compactSummary, messageLabel } from './message-summary';
import { iviStatus } from './ivi-report';
import { packetBadge } from './packet-badge';
import { settingsView, updateNativeSummary } from './settings-view';
import { signalGroups, signalIntersectionName } from './signal-groups';
import { SignalTimeline, TimelineIntersection } from './signal-timeline';
import { enumText, t } from './strings';
import { SurfaceHistory } from './surfaces';
import css from './styles.css';

const PAGE = 45;
const MAP_PAGE = 500;
const MAP_FRESHNESS_REFRESH_MS = 15_000;
const DRAWER_SIZES = ['collapsed', 'preview', 'expanded'] as const;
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
  private readonly mapWorkspace = element('section', { className: 'map-workspace' });
  private readonly mapCanvas = element('div', { className: 'map-canvas' });
  private readonly mapToolbar = element('div', { className: 'map-toolbar' });
  private readonly mapChoices = element('div', { className: 'map-choices' });
  private readonly legend = element('div', { className: 'legend map-overlay' });
  private readonly trailLegend = element('p', { className: 'trail-legend', text: t('camTrailsLegend') });
  private readonly mapFeedback = element('div', { className: 'map-feedback' });
  private readonly packetDrawer = element('section', { className: 'packet-drawer' });
  private readonly drawerGrip = element('div', { className: 'drawer-grip' });
  private readonly drawerHeading = element('h2', { text: t('count') });
  private readonly drawerBody = element('div', { className: 'drawer-body' });
  private readonly drawerActions = element('div', { className: 'drawer-actions toolbar' });
  private readonly drawerCollapse = button('⌄', () => this.resizeDrawer(-1), 'drawer-button');
  private readonly drawerExpand = button('⌃', () => this.resizeDrawer(1), 'drawer-button');
  private readonly mapPeriod = select(ranges, 'live');
  private readonly mapMode = select([['latest', t('latest')], ['observations', t('observations')]], 'latest');
  private readonly mapFilter = button(t('filter'), () => this.openFilter());
  private readonly mapLegend = button(t('legend'), () => this.toggleLegend());
  private readonly filterDialog = element('dialog', { className: 'map-filter' });
  private readonly filterDialogBody = element('div', { className: 'map-filter-body' });
  private readonly surfaces = new SurfaceHistory();
  private readonly intersectionExplorer = new IntersectionExplorer(() => this.surfaces.close('intersection'),
    (path, signal) => this.hassState!.fetchWithAuth(path, { signal }),
    (id, index) => this.call<LayoutReport>('intersection', { packet_id: String(id), index }),
    values => this.call<SignalWindow>('intersection_signals', values),
    values => this.call('intersection_signals', values),
    at => this.replayTime(at), () => this.hassState?.language, () => {
      this.surfaces.close('intersection');
      this.clearLaneSelection();
    });
  private laneSelection = 0;
  private laneSource?: { packet_id: Id; index: number; layoutKey?: string; coverage?: number };
  private readonly laneFeedback = element('div', { className: 'lane-feedback toolbar' });
  private readonly fullTrailFeedback = element('div', { className: 'lane-feedback full-trail-feedback toolbar' });
  private fullTrailSequence = 0;
  private readonly timeline = new SignalTimeline(() => this.surfaces.close('signals'),
    (filters, limit, cursor) => this.call<Page<Packet>>('list', { filters, limit, cursor }));
  private readonly toolbarObserver = new ResizeObserver(() => this.layoutMap());
  private readonly resultStatus = element('p', { className: 'form-note result-note' });
  private readonly map = new TrafficMap(() => { this.scheduleMap(); this.syncLaneFeedback(); }, points => this.explore(points),
    async (path, signal) => this.hassState!.fetchWithAuth(path, { signal }),
    () => { void this.fitMap(); }, () => this.toggleExpandedMap());
  private readonly inspector = element('dialog', { className: 'inspector' });
  private readonly inspectorTitle = element('h2');
  private readonly inspectorBody = element('div', { className: 'inspector-body' });
  private readonly selected = new Set<string>();
  private readonly openGroups = new Set<string>();
  private readonly tabButtons = new Map<Tab, HTMLButtonElement>();
  private readonly onVisibility = () => this.visibilityChanged();
  private readonly onLocation = () => this.openFromLocation();
  private readonly onBack = () => {
    this.surfaces.navigate();
    this.openFromLocation();
  };
  private readonly onMapKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || this.inspector.open || this.filterDialog.open || this.timeline.dialog.open || this.intersectionExplorer.dialog.open || !this.surfaces.top) return;
    event.preventDefault();
    event.stopPropagation();
    this.surfaces.close(this.surfaces.top);
  };
  private readonly onFullscreen = () => {
    if (this.expanded && this.nativeFullscreen && document.fullscreenElement !== this) this.surfaces.close('fullscreen');
  };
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
  private camTrails = false;
  private pausedAt?: number;
  private paged = false;
  private drawerSize = 1;
  private expanded = false;
  private nativeFullscreen = false;
  private pendingMapFit = false;
  private fitSequence = 0;
  private mapResult?: MapPage;
  private mapFailed = false;
  private onScreen = false;
  private rows: (Packet | Group | Station)[] = [];
  private cursor?: Cursor | null;
  private querySequence = 0;
  private mapSequence = 0;
  private packetSequence = 0;
  private timer?: number;
  private mapTimer?: number;
  private freshnessTimer?: number;
  private unsubscribe?: () => Promise<void> | void;
  private subscribing = false;
  private packetId?: string;
  private returnFocus?: HTMLElement;
  private returnMapFocus?: HTMLElement;

  constructor() {
    super();
    const style = element('style', { text: css });
    this.menu.setAttribute('aria-label', t('haMenu'));
    this.menu.hidden = true;
    const top = element('header', {}, element('div', { className: 'brand' }, this.menu, element('h1', { text: t('title') })), this.recording);
    this.navigation.setAttribute('aria-label', t('title'));
    for (const tab of TABS) {
      const choice = button(t(tab), () => this.switchTab(tab));
      choice.hidden = tab === 'settings';
      this.tabButtons.set(tab, choice);
      this.navigation.append(choice);
    }
    this.resultStatus.setAttribute('role', 'status');
    this.warnings.setAttribute('aria-live', 'polite');
    this.warnings.className = 'warnings';
    this.inspectorTitle.id = 'packet-title';
    this.inspector.setAttribute('aria-labelledby', this.inspectorTitle.id);
    const close = button('×', () => this.closeInspector(), 'close');
    close.setAttribute('aria-label', t('close'));
    this.inspector.append(element('div', { className: 'inspector-head' }, this.inspectorTitle, close), this.inspectorBody);
    this.inspector.addEventListener('cancel', event => { event.preventDefault(); this.closeInspector(); });
    this.setupMapWorkspace();
    this.frame.append(top, this.navigation, this.warnings, this.filterArea, this.content, this.filterDialog, this.inspector, this.timeline.dialog, this.intersectionExplorer.dialog);
    this.root.append(style, this.frame);
    this.root.addEventListener('keydown', event => this.onMapKey(event as KeyboardEvent));
    this.buildTab();
  }

  set narrow(flag: boolean) { this.menu.hidden = !flag; }

  set hass(hass: Hass) {
    const first = !this.hassState;
    const changed = this.hassState?.connection !== hass.connection;
    const wasAdmin = this.hassState?.user?.is_admin;
    const changedUser = !first && this.hassState?.user?.id !== hass.user?.id;
    if (changedUser) {
      this.camTrails = false;
      this.syncMapToolbar();
    }
    if (changed || changedUser) {
      this.invalidateMapTrails();
      this.clearFullTrail();
    }
    this.hassState = hass;
    if (changed || changedUser || (wasAdmin && !hass.user?.is_admin)) {
      this.surfaces.close('intersection');
      this.surfaces.close('signals');
      this.clearLaneSelection();
    }
    this.map.setStorageScope(hass.user?.id);
    const isAdmin = hass.user?.is_admin === true;
    this.tabButtons.get('settings')?.toggleAttribute('hidden', !isAdmin);
    if (!isAdmin && this.tab === 'settings') this.switchTab('map');
    if (wasAdmin && !isAdmin && this.packetId) this.openPacket(this.packetId, false);
    this.map.setHome(hass.config?.latitude, hass.config?.longitude);
    const themeMode = hass.themes == null ? null : hass.themes.darkMode ? 'dark' : 'light';
    if (themeMode !== this.getAttribute('theme-mode')) {
      if (themeMode) this.setAttribute('theme-mode', themeMode);
      else this.removeAttribute('theme-mode');
    }
    if (changed) this.stopSubscription();
    if (first || changed || changedUser) this.visibilityChanged();
  }

  connectedCallback(): void {
    if (this.tab === 'map' && this.status) this.map.mount();
    this.visibilityObserver.observe(this);
    this.toolbarObserver.observe(this.mapToolbar);
    window.addEventListener('popstate', this.onBack);
    window.addEventListener('location-changed', this.onLocation);
    document.addEventListener('visibilitychange', this.onVisibility);
    document.addEventListener('fullscreenchange', this.onFullscreen);
  }

  disconnectedCallback(): void {
    this.surfaces.close('intersection');
    this.surfaces.close('signals');
    this.clearLaneSelection();
    this.visibilityObserver.disconnect();
    this.onScreen = false;
    this.clearMapTrails();
    this.clearFullTrail();
    this.map.unmount();
    this.toolbarObserver.disconnect();
    this.fitSequence++;
    this.mapSequence++;
    this.querySequence++;
    window.removeEventListener('popstate', this.onBack);
    window.removeEventListener('location-changed', this.onLocation);
    document.removeEventListener('visibilitychange', this.onVisibility);
    document.removeEventListener('fullscreenchange', this.onFullscreen);
    this.visibilityChanged();
  }

  private get visible(): boolean { return Boolean(this.hassState && this.isConnected && this.onScreen && !document.hidden); }
  private get paused(): boolean { return this.pausedAt != null; }
  private get canRefreshMap(): boolean { return this.range === 'live' && !this.paused && !this.packetId; }
  private get canRefresh(): boolean { return this.canRefreshMap && !this.paged && !this.openGroups.size && !this.timeline.dialog.open && !this.intersectionExplorer.dialog.open; }

  private call<T>(name: string, request: Record<string, unknown> = {}): Promise<T> {
    return this.hassState?.callWS<T>({ type: `its_g5/${name}`, ...request }) ?? Promise.reject(Error(t('failed')));
  }

  private time(value?: number | null): string { return localTime(value, this.hassState?.language, this.hassState?.config?.time_zone); }
  private replayTime(value: number): string {
    return new Intl.DateTimeFormat(this.hassState?.language, {
      timeZone: this.hassState?.config?.time_zone, month: 'short', day: 'numeric', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
    }).format(value / 1000);
  }
  private date(value: string): number | undefined { return localInput(value, this.hassState?.config?.time_zone); }
  private receiver(id: string): string { return this.status?.settings?.receiver_names?.[id] ?? id; }
  private async destinations(): Promise<Destination[]> { return (await this.call<Page<Destination>>('destinations')).items; }

  private visibilityChanged(): void {
    this.intersectionExplorer.setVisible(this.visible);
    if (!this.visible) {
      this.stopSubscription();
      clearTimeout(this.timer);
      clearTimeout(this.mapTimer);
      clearInterval(this.freshnessTimer);
      this.freshnessTimer = undefined;
      this.timer = undefined;
      this.mapTimer = undefined;
      return;
    }
    void this.subscribe();
    void this.loadStatus();
    if (this.canRefresh || !this.rows.length) void this.refresh();
    if (this.tab === 'map' && this.status) this.map.mount();
    this.freshnessTimer ??= window.setInterval(() => {
      if (this.tab === 'map' && this.mode === 'latest' && this.canRefreshMap) void this.loadMap();
      void this.checkLaneSource();
    }, MAP_FRESHNESS_REFRESH_MS);
    this.openFromLocation();
  }

  private async subscribe(): Promise<void> {
    const connection = this.hassState?.connection;
    if (!connection || this.unsubscribe || this.subscribing) return;
    this.subscribing = true;
    try {
      const stop = await connection.subscribeMessage(event => {
        if (event.kind === 'packets') this.intersectionExplorer.packetsChanged();
        if (!this.visible || this.timer !== undefined) return;
        this.timer = window.setTimeout(() => {
          this.timer = undefined;
          if (event.kind === 'status' || this.tab === 'settings') void this.loadStatus();
          if (this.canRefresh && this.tab !== 'settings') void this.refresh();
          else if (this.tab === 'map' && this.canRefreshMap) void this.loadMap();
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
    if (tab === this.tab) return;
    this.surfaces.closeAll();
    this.clearLaneSelection();
    if (this.tab === 'map') {
      this.clearFullTrail();
      this.clearMapTrails();
      this.map.unmount();
    }
    this.tab = tab;
    this.paged = false;
    this.openGroups.clear();
    this.rows = [];
    this.cursor = undefined;
    this.querySequence++;
    this.mapSequence++;
    this.fitSequence++;
    clearTimeout(this.mapTimer);
    this.buildTab();
    this.tabButtons.get(tab)?.focus({ preventScroll: true });
    void this.refresh();
  }

  private buildTab(): void {
    for (const [tab, control] of this.tabButtons) control.setAttribute('aria-current', tab === this.tab ? 'page' : 'false');
    this.frame.dataset.view = this.tab;
    this.filterArea.hidden = this.tab === 'map' || this.tab === 'settings';
    if (!this.filterArea.hidden) this.buildFilters();
    this.content.replaceChildren();
    this.resultStatus.textContent = '';
    if (this.tab === 'settings') {
      this.buildSettings();
      return;
    }
    if (this.tab === 'map') {
      this.content.append(this.mapWorkspace);
      this.drawerBody.append(this.selection, this.resultStatus, this.list);
      this.drawerActions.replaceChildren(this.listActions());
      this.syncMapToolbar();
      this.updateDrawer();
      if (this.isConnected && this.status) this.map.mount();
    } else {
      this.content.append(element('section', { className: 'card list-card' },
        element('div', { className: 'bar' }, element('h2', { text: t(this.tab) }), this.listActions()), this.selection, this.resultStatus, this.list));
    }
    this.renderRows();
  }

  private listActions(): HTMLElement {
    const grouped = button(t('groups'), () => this.switchGrouping(true));
    grouped.setAttribute('aria-pressed', String(this.grouped));
    const individual = button(t('packets'), () => this.switchGrouping(false));
    individual.setAttribute('aria-pressed', String(!this.grouped));
    const pause = button(this.paused ? t('resume') : t('pause'), () => {
      this.pausedAt = this.paused ? undefined : Date.now() * 1000;
      pause.setAttribute('aria-pressed', String(this.paused));
      pause.textContent = this.paused ? t('resume') : t('pause');
      if (this.camTrails && this.tab === 'map') this.invalidateMapTrails();
      if (!this.paused) void this.reload();
      else if (this.camTrails && this.tab === 'map') void this.loadMap();
    });
    pause.setAttribute('aria-pressed', String(this.paused));
    return element('div', { className: 'toolbar' }, this.tab !== 'stations' ? element('div', { className: 'segments' }, grouped, individual) : null,
      pause, button(t('refresh'), () => {
        if (this.paused) this.pausedAt = Date.now() * 1000;
        void this.reload();
      }));
  }

  private switchGrouping(grouped: boolean): void {
    if (this.grouped === grouped) return;
    this.grouped = grouped;
    const holder = this.tab === 'map' ? this.drawerActions : this.content.querySelector('.bar');
    if (holder) {
      const current = holder.querySelector('.toolbar');
      const actions = this.listActions();
      current?.replaceWith(actions);
      actions.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({ preventScroll: true });
    }
    void this.reload();
  }

  private setupMapWorkspace(): void {
    this.mapPeriod.setAttribute('aria-label', t('received'));
    this.mapPeriod.addEventListener('change', () => {
      if (this.mapPeriod.value === 'custom') {
        this.openFilter(true);
        this.syncMapToolbar();
      } else {
        this.applyFilters(this.filters, this.mapPeriod.value, this.customStart, this.customEnd);
      }
    });
    this.mapMode.setAttribute('aria-label', t('mapMode'));
    this.mapMode.addEventListener('change', () => {
      this.clearLaneSelection();
      this.mode = this.mapMode.value === 'observations' ? 'observations' : 'latest';
      this.invalidateMapTrails();
      void this.loadMap();
    });
    this.mapFilter.setAttribute('aria-haspopup', 'dialog');
    this.mapLegend.setAttribute('aria-expanded', 'false');
    this.mapFeedback.setAttribute('role', 'status');
    this.legend.hidden = true;
    this.trailLegend.hidden = true;
    const keys = [
      ['car', t('legendMobile')], ['roadside', t('legendRsu')], ['mapem', 'MAPEM layout'],
      ['spatem', 'SPATEM signals'], ['event', t('event')], ['ivim', t('iviReference')],
    ] as const;
    this.legend.append(...keys.map(([kind, label]) => {
      const glyph = element('span', { className: 'report-glyph' });
      glyph.append(markerIcon(kind, 0));
      return element('div', {}, glyph, label);
    }), element('p', { className: 'form-note', text: t('derived') + ' · dashed outline' }));
    this.legend.append(this.trailLegend);
    this.mapToolbar.append(this.mapPeriod, this.mapFilter, this.mapMode, this.mapLegend);
    this.mapChoices.hidden = true;
    this.laneFeedback.hidden = true;
    this.fullTrailFeedback.hidden = true;
    this.mapCanvas.append(this.map.root, this.mapToolbar, this.legend, this.mapChoices, this.mapFeedback, this.laneFeedback, this.fullTrailFeedback);
    this.packetDrawer.setAttribute('aria-labelledby', 'map-packet-title');
    this.drawerHeading.id = 'map-packet-title';
    this.drawerBody.id = 'map-packet-body';
    this.drawerCollapse.setAttribute('aria-label', t('drawerCollapse'));
    this.drawerExpand.setAttribute('aria-label', t('drawerExpand'));
    this.drawerCollapse.title = t('drawerCollapse');
    this.drawerExpand.title = t('drawerExpand');
    for (const control of [this.drawerCollapse, this.drawerExpand]) control.setAttribute('aria-controls', this.drawerBody.id);
    const grip = this.drawerGrip;
    grip.tabIndex = 0;
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-label', t('drawerResize'));
    grip.setAttribute('aria-controls', this.drawerBody.id);
    grip.setAttribute('aria-orientation', 'horizontal');
    grip.setAttribute('aria-valuemin', '0');
    grip.setAttribute('aria-valuemax', String(DRAWER_SIZES.length - 1));
    grip.addEventListener('keydown', event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      event.stopPropagation();
      this.resizeDrawer(event.key === 'ArrowUp' ? 1 : -1);
      grip.focus({ preventScroll: true });
    });
    const head = element('div', { className: 'drawer-head' }, this.drawerHeading,
      element('div', { className: 'drawer-buttons' }, this.drawerCollapse, this.drawerExpand));
    let drag: { pointer: number; y: number; height: number; size: number; minimum: string } | undefined;
    grip.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || drag) return;
      const minimum = this.drawerSize === 2 ? 'var(--drawer-preview-height)'
        : `${this.packetDrawer.clientTop + grip.offsetHeight + head.offsetHeight}px`;
      drag = { pointer: event.pointerId, y: event.clientY, height: this.packetDrawer.getBoundingClientRect().height,
        size: this.drawerSize, minimum };
      grip.setPointerCapture(event.pointerId);
    });
    grip.addEventListener('pointermove', event => {
      if (drag?.pointer !== event.pointerId || drag.size !== this.drawerSize) return;
      const height = drag.height + drag.y - event.clientY;
      this.packetDrawer.dataset.dragging = '';
      this.packetDrawer.style.setProperty('--drawer-drag-height', `clamp(${drag.minimum}, ${height}px, var(--drawer-drag-limit))`);
      if (drag.size === 0) this.drawerBody.hidden = height <= drag.height;
    });
    const finishDrag = (event: PointerEvent, commit: boolean) => {
      if (drag?.pointer !== event.pointerId) return;
      const { size, y } = drag;
      drag = undefined;
      delete this.packetDrawer.dataset.dragging;
      this.packetDrawer.style.removeProperty('--drawer-drag-height');
      this.updateDrawer();
      const distance = y - event.clientY;
      if (commit && size === this.drawerSize && Math.abs(distance) > 24) this.resizeDrawer(Math.sign(distance));
    };
    grip.addEventListener('pointerup', event => finishDrag(event, true));
    grip.addEventListener('pointercancel', event => finishDrag(event, false));
    grip.addEventListener('lostpointercapture', event => finishDrag(event, false));
    this.packetDrawer.append(grip, head, this.drawerActions, this.drawerBody);
    this.mapWorkspace.append(this.mapCanvas, this.packetDrawer);
    const heading = element('h2', { text: t('filter') });
    heading.id = 'map-filter-title';
    this.filterDialog.setAttribute('aria-labelledby', heading.id);
    const close = this.closeControl(t('closeFilters'), () => this.surfaces.close('filter'));
    this.filterDialog.append(element('div', { className: 'sheet-heading' }, heading, close), this.filterDialogBody);
    this.filterDialog.addEventListener('cancel', event => { event.preventDefault(); this.surfaces.close('filter'); });
  }

  private closeControl(label: string, action: () => void): HTMLButtonElement {
    const control = button('×', action, 'close');
    control.setAttribute('aria-label', label);
    return control;
  }

  private syncMapToolbar(): void {
    this.mapPeriod.value = this.range;
    this.mapMode.value = this.mode;
    const count = Object.keys(this.filters).filter(key => !['start_us', 'end_us', 'denm_sequence'].includes(key)).length;
    const active = count + Number(this.camTrails);
    this.mapFilter.textContent = active ? t('activeFilters', { count: active }) : t('filter');
    this.trailLegend.hidden = !this.camTrails;
  }

  private layoutMap(): void {
    if (this.tab !== 'map') return;
    const toolbar = this.mapToolbar.getBoundingClientRect();
    const canvas = this.mapCanvas.getBoundingClientRect();
    const top = Math.ceil(toolbar.bottom - canvas.top);
    this.mapCanvas.style.setProperty('--g5-map-toolbar-height', `${top}px`);
    this.map.setPadding({ top: top + 16, right: 64, bottom: 40, left: 30 });
  }

  private openFilter(custom = false): void {
    const focused = this.root.activeElement instanceof HTMLElement ? this.root.activeElement : this.mapFilter;
    this.buildFilters(true, custom);
    this.filterDialog.showModal();
    this.surfaces.open('filter', () => {
      this.filterDialog.close();
      focused.focus({ preventScroll: true });
    });
  }

  private toggleLegend(): void {
    if (!this.legend.hidden) { this.surfaces.close('legend'); return; }
    this.legend.hidden = false;
    this.mapLegend.setAttribute('aria-expanded', 'true');
    this.surfaces.open('legend', () => {
      this.legend.hidden = true;
      this.mapLegend.setAttribute('aria-expanded', 'false');
      this.mapLegend.focus({ preventScroll: true });
    });
  }

  private resizeDrawer(direction: number): void {
    const next = this.drawerSize + direction;
    if (next < 0 || next >= DRAWER_SIZES.length) return;
    if (this.drawerSize === 2) {
      this.surfaces.close('drawer');
      return;
    }
    this.drawerSize = next;
    this.updateDrawer();
    if (next === 2) this.surfaces.open('drawer', () => {
      this.drawerSize = 1;
      this.updateDrawer();
      this.drawerExpand.focus({ preventScroll: true });
    });
    if (next === 2) this.drawerCollapse.focus({ preventScroll: true });
    else if (next === 0) this.drawerExpand.focus({ preventScroll: true });
  }

  private updateDrawer(): void {
    const size = DRAWER_SIZES[this.drawerSize];
    if (this.packetDrawer.dataset.size !== size) {
      delete this.packetDrawer.dataset.dragging;
      this.packetDrawer.style.removeProperty('--drawer-drag-height');
      this.packetDrawer.dataset.size = size;
    }
    if (!this.packetDrawer.hasAttribute('data-dragging')) this.drawerBody.hidden = this.drawerSize === 0;
    this.drawerActions.hidden = this.drawerSize !== 2;
    this.drawerGrip.setAttribute('aria-valuenow', String(this.drawerSize));
    this.drawerCollapse.disabled = this.drawerSize === 0;
    this.drawerExpand.disabled = this.drawerSize === 2;
    this.drawerExpand.setAttribute('aria-expanded', String(this.drawerSize !== 0));
  }

  private toggleExpandedMap(): void {
    if (this.expanded) { this.surfaces.close('fullscreen'); return; }
    const focused = this.root.activeElement instanceof HTMLElement ? this.root.activeElement : undefined;
    this.expanded = true;
    this.frame.dataset.mapExpanded = '';
    this.map.setExpanded(true);
    this.surfaces.open('fullscreen', () => {
      this.expanded = false;
      this.nativeFullscreen = false;
      delete this.frame.dataset.mapExpanded;
      this.map.setExpanded(false);
      if (document.fullscreenElement === this) void document.exitFullscreen().catch(() => undefined);
      focused?.focus({ preventScroll: true });
    });
    if (document.fullscreenEnabled && this.requestFullscreen) {
      void this.requestFullscreen().then(() => {
        if (this.expanded) this.nativeFullscreen = true;
        else if (document.fullscreenElement === this) void document.exitFullscreen().catch(() => undefined);
      }).catch(() => undefined);
    }
  }

  private buildFilters(map = false, custom = false): void {
    const period = select(ranges, custom ? 'custom' : this.range);
    const start = input('datetime-local', this.customStart);
    const end = input('datetime-local', this.customEnd);
    const times = element('div', { className: 'form-grid custom-range' }, labeled(t('start'), start), labeled(t('end'), end));
    const receiverIds = (this.status?.receivers ?? []).map(row => row.id);
    if (this.filters.receiver && !receiverIds.includes(this.filters.receiver)) receiverIds.push(this.filters.receiver);
    const receivers = select([['', t('all')], ...receiverIds.map((id): [string, string] => [id, this.receiver(id)])], this.filters.receiver);
    receivers.dataset.receivers = '';
    const types = stateControl([...messageTypes, 'BEACON'], this.filters.message_type);
    const station = input('number', String(this.filters.station_id ?? ''), { min: '0', max: '4294967295' });
    const intersection = input('number', String(this.filters.intersection_id ?? ''), { min: '0', max: '65535' });
    const security = stateControl(securities, this.filters.security);
    const state = stateControl(states, this.filters.state);
    const denmOrigin = input('number', String(this.filters.denm_origin ?? ''), { min: '0', max: '4294967295' });
    const denmSequence = input('number', String(this.filters.denm_sequence ?? ''), { min: '0', max: '65535' });
    const search = input('search', this.filters.search ?? '', { maxlength: '200' });
    const info = element('p', { className: 'form-note' });
    info.setAttribute('role', 'status');
    const fields = element('div', { className: 'form-grid' },
      labeled(t('receiver'), receivers), labeled(t('type'), types), labeled(t('station'), station), labeled(t('intersection'), intersection),
      labeled(t('security'), security), labeled(t('state'), state), labeled(t('denmOrigin'), denmOrigin), labeled(t('denmSequence'), denmSequence));
    const advanced = element('details', { className: 'advanced' }, element('summary', { text: t('filter') }), map ? null : fields);
    advanced.open = Boolean(Object.keys(this.filters).some(key => key !== 'start_us' && key !== 'end_us' && key !== 'search'));
    const apply = element('button', { text: t('apply'), className: 'primary' });
    apply.type = 'submit';
    const actions = element('div', { className: 'toolbar filter-actions' }, apply, button(t('clear'), () => this.clearFilters(map)));
    const main = element('div', { className: 'filter-main' }, labeled(t('received'), period), labeled(t('search'), search), map ? null : actions);
    const trailToggle = input('checkbox', '', { 'aria-describedby': 'cam-trails-hint' });
    trailToggle.checked = this.camTrails;
    const trailHint = element('p', { className: 'form-note', text: t('camTrailsHint') });
    trailHint.id = 'cam-trails-hint';
    const trails = map ? element('div', {}, labeled(t('camTrails'), trailToggle), trailHint) : null;
    const form = element('form', { className: 'filters' }, main, times, map ? fields : advanced, trails, info, map ? actions : null);
    const showTime = () => { times.hidden = period.value !== 'custom'; start.required = !times.hidden; end.required = !times.hidden; };
    period.addEventListener('change', showTime);
    showTime();
    form.addEventListener('submit', event => {
      event.preventDefault();
      try {
        if (Boolean(denmOrigin.value) !== Boolean(denmSequence.value)) throw Error(t('denmPair'));
        this.applyFilters({
          denm_origin: identifier(denmOrigin.value),
          denm_sequence: identifier(denmSequence.value),
          receiver: receivers.value || undefined,
          message_type: types.value || undefined,
          station_id: identifier(station.value),
          intersection_id: identifier(intersection.value),
          security: security.value || undefined,
          state: state.value || undefined,
          search: search.value.trim() || undefined,
        }, period.value, start.value, end.value, map ? trailToggle.checked : this.camTrails);
        if (map) this.surfaces.close('filter');
        info.textContent = '';
      } catch (error) { info.textContent = errorText(error); }
    });
    (map ? this.filterDialogBody : this.filterArea).replaceChildren(form);
  }

  private applyFilters(values: Filters, range: string, start: string, end: string, camTrails = this.camTrails): void {
    const onlyTrails = camTrails !== this.camTrails && range === this.range && start === this.customStart &&
      end === this.customEnd && Object.entries(values).every(([key, value]) => value === this.filters[key as keyof Filters]) &&
      Object.keys(this.filters).every(key => ['start_us', 'end_us'].includes(key) || key in values);
    const filters = { ...values, start_us: undefined, end_us: undefined };
    if (range === 'custom') {
      const from = this.date(start), until = this.date(end);
      if (from == null || until == null || from >= until) throw Error(t('badRange'));
      Object.assign(filters, { start_us: from, end_us: until });
    } else if (range !== 'live') {
      const until = Date.now() * 1000;
      Object.assign(filters, { start_us: until - minutes[range] * 60_000_000, end_us: until });
    }
    this.camTrails = camTrails;
    if (!onlyTrails) {
      this.clearLaneSelection();
      this.clearFullTrail();
    }
    this.invalidateMapTrails();
    if (onlyTrails) {
      this.syncMapToolbar();
      void this.loadMap();
      return;
    }
    this.range = range;
    this.customStart = start;
    this.customEnd = end;
    this.filters = Object.fromEntries(Object.entries(filters).filter(([, value]) => value != null));
    this.pendingMapFit = true;
    this.syncMapToolbar();
    void this.reload();
  }

  private clearFilters(map: boolean): void {
    this.applyFilters({}, 'live', '', '', map ? false : this.camTrails);
    if (map) this.surfaces.close('filter');
    else this.buildFilters();
  }

  private effectiveFilters(): Filters {
    if (this.range !== 'live') return this.filters;
    return { ...this.filters, start_us: (this.pausedAt ?? Date.now() * 1000) - minutes.live * 60_000_000,
      ...(this.pausedAt ? { end_us: this.pausedAt } : {}) };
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
    await Promise.all([this.loadRows(), this.tab === 'map'
      ? this.pendingMapFit ? this.fitMap() : this.loadMap() : Promise.resolve()]);
  }

  private async loadStatus(rebuild = false): Promise<void> {
    if (!this.visible) return;
    try {
      const status = await this.call<Status>('status');
      this.applyStatus(status);
      if (this.tab === 'settings' && (rebuild || !this.content.querySelector('.settings-grid'))) this.buildSettings();
    } catch (error) {
      if ((error as { code?: string })?.code === 'unauthorized') {
        this.clearFullTrail();
        this.clearLaneSelection();
        this.surfaces.close('intersection');
      }
      if (this.tab === 'settings') this.content.replaceChildren(this.loadError(error, () => { void this.loadStatus(true); }));
      if (this.tab === 'map' && !this.status) {
        this.mapFeedback.replaceChildren(this.loadError(error, () => { void this.loadStatus(); }));
      }
    }
  }

  private applyStatus(status: Status): void {
    const initial = !this.status;
    this.status = status;
    this.recording.textContent = status.recording === true ? t('recording') : status.recording === false ? t('paused') : String(status.recording ?? t('waiting'));
    this.recording.classList.toggle('active', status.recording === true);
    this.warnings.replaceChildren(...(status.warnings ?? []).map(warning => element('p', { className: 'warning', text: warning })));
    this.map.configure(status.settings ?? {});
    if (this.tab === 'settings') updateNativeSummary(this.content, status);
    if (initial && this.tab === 'map' && this.visible) {
      this.map.mount();
      if (this.pendingMapFit) void this.fitMap();
      else void this.loadMap();
    }
    const filters = this.tab === 'map' ? this.filterDialogBody : this.filterArea;
    const receivers = filters.querySelector<HTMLSelectElement>('select[data-receivers]');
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
      configure: async (settings: Settings, confirmMobile?: boolean) => {
        const updated = await this.call<Status>('configure', { settings, ...(confirmMobile ? { confirm_mobile: true } : {}) });
        this.applyStatus(updated);
        return updated;
      },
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
      this.renderMapFeedback();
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

  private fullTrailButton(report: Observation | Packet, packetId: Id): HTMLButtonElement | null {
    if (this.tab !== 'map' || report.message_type !== 'CAM' || report.station_id == null ||
        !(Number(report.station_type) >= 1 && Number(report.station_type) <= 11)) return null;
    return button(t('showFullTrail'), () => void this.showFullTrail(packetId, report), 'quiet');
  }

  private clearFullTrail(): void {
    this.fullTrailSequence++;
    this.fullTrailFeedback.hidden = true;
    this.fullTrailFeedback.replaceChildren();
    this.map.setFullTrail();
  }

  private async showFullTrail(packetId: Id, report: Observation | Packet): Promise<void> {
    this.surfaces.close('choices');
    this.clearLaneSelection();
    this.clearFullTrail();
    const serial = this.fullTrailSequence;
    const navigation = this.map.navigationRevision;
    const filters = this.effectiveFilters();
    const start = Math.max(0, filters.start_us ?? 0);
    const end = filters.end_us ?? Math.max(report.received_us, Date.now() * 1000) + 1;
    const segments: CamTrail['segments'] = [];
    let cursor: Cursor | null = null;
    let snapshot: Id | undefined;
    const label = element('span', { text: t('loadingFullTrail') });
    label.setAttribute('role', 'status');
    const fit = button(t('fitFullTrail'), () => this.map.fitFullTrail(), 'quiet');
    fit.disabled = true;
    const clear = button(t('clearFullTrail'), () => {
      this.clearFullTrail();
      this.mapCanvas.querySelector<HTMLElement>('.map-stage')?.focus({ preventScroll: true });
    }, 'quiet');
    this.fullTrailFeedback.replaceChildren(label, fit, clear);
    this.fullTrailFeedback.hidden = false;
    clear.focus({ preventScroll: true });
    try {
      do {
        const page: CamTrailPage = await this.call('cam_trail', {
          packet_id: String(packetId), start_us: start, end_us: end,
          ...(cursor && snapshot != null ? { cursor, snapshot_id: String(snapshot) } : {}),
        });
        if (serial !== this.fullTrailSequence) return;
        segments.push(...page.segments);
        cursor = page.cursor;
        snapshot = page.snapshot_id;
      } while (cursor);
      if (!segments.length) {
        label.textContent = t('noFullTrail');
        return;
      }
      const trail = { receiver: report.receiver, station_id: report.station_id!, segments };
      this.map.setFullTrail(trail);
      label.textContent = t('fullTrailStation', { station: trail.station_id });
      label.title = t('dateTime', { start: this.time(start), end: this.time(end) });
      fit.disabled = false;
      if (this.map.navigationRevision === navigation) this.map.fitFullTrail();
    } catch (error) {
      if (serial !== this.fullTrailSequence) return;
      label.textContent = errorText(error);
    }
  }

  private invalidateMapTrails(): void {
    this.mapSequence++;
    this.fitSequence++;
    this.clearMapTrails();
  }

  private clearMapTrails(): void {
    this.map.clearTrails();
    if (this.mapResult) {
      delete this.mapResult.trails;
      delete this.mapResult.trails_truncated;
    }
    this.mapFeedback.querySelector('.trail-limit')?.remove();
  }

  private get mapRequest(): Record<string, unknown> {
    return { filters: this.effectiveFilters(), limit: MAP_PAGE, mode: this.mode, live: this.range === 'live' };
  }

  private async loadMap(): Promise<void> {
    if (!this.status || !this.visible || this.tab !== 'map') return;
    clearTimeout(this.mapTimer);
    this.mapTimer = undefined;
    const serial = ++this.mapSequence;
    const bounds = this.map.bounds();
    try {
      const result = await this.call<MapPage>('map', { ...this.mapRequest, bounds, ...(this.camTrails && bounds ? { cam_trails: true } : {}) });
      if (serial !== this.mapSequence) return;
      this.mapResult = result;
      this.mapFailed = false;
      this.map.update(result.items, this.mode === 'observations', Boolean(result.truncated), undefined,
        this.range === 'live' && !this.paused, this.camTrails ? result.trails : undefined);
      this.renderMapFeedback();
    } catch (error) {
      if (serial !== this.mapSequence) return;
      this.mapFailed = true;
      if ((error as { code?: string })?.code === 'unauthorized') this.clearFullTrail();
      this.clearMapTrails();
      this.mapFeedback.replaceChildren(this.loadError(error, () => { void this.loadMap(); }));
    }
  }

  private async fitMap(): Promise<void> {
    if (!this.status || !this.visible || this.tab !== 'map') return;
    this.pendingMapFit = false;
    const serial = ++this.fitSequence;
    this.mapSequence++;
    const navigation = this.map.navigationRevision;
    try {
      const result = await this.call<MapPage>('map', { ...this.mapRequest, extent_only: true });
      if (serial !== this.fitSequence || navigation !== this.map.navigationRevision) return;
      if (result.extent) this.map.fitExtent(result.extent);
      clearTimeout(this.mapTimer);
      this.mapTimer = undefined;
      await this.loadMap();
    } catch (error) {
      if (serial !== this.fitSequence || navigation !== this.map.navigationRevision) return;
      this.mapFailed = true;
      if ((error as { code?: string })?.code === 'unauthorized') this.clearFullTrail();
      this.clearMapTrails();
      this.mapFeedback.replaceChildren(this.loadError(error, () => { void this.fitMap(); }));
    }
  }

  private renderMapFeedback(): void {
    const result = this.mapResult;
    if (this.tab !== 'map' || !result || this.mapFailed) return;
    if (result.truncated) {
      const message = result.total != null
        ? t(this.mode === 'observations' ? 'limitedObservations' : 'limitedResults', { count: result.items.length, total: result.total })
        : t('limited');
      this.mapFeedback.replaceChildren(message, button(t('refineFilters'), () => this.openFilter(), 'quiet'));
    } else if (result.items.length) {
      this.mapFeedback.replaceChildren();
    } else if (!this.rows.length) {
      this.mapFeedback.replaceChildren(t('empty'), button(t('lastDay'), () => this.applyFilters(this.filters, 'lastDay', '', ''), 'quiet'));
    } else if (result.has_locations) {
      this.mapFeedback.replaceChildren(t('noMarkers'), button(t('findPositions'), () => { void this.fitMap(); }, 'quiet'));
    } else {
      this.mapFeedback.replaceChildren(result.has_positions ? t('noLivePositions') : t('positionlessPackets'));
    }
    if (this.camTrails && result.trails_truncated) {
      this.mapFeedback.append(element('p', { className: 'trail-limit', text: t('camTrailsLimited') }));
    }
  }

  private markerHeading(point: Observation): string {
    if (point.role === 'ivi_reference') return t('iviReference');
    if (point.mapem?.[0]) return junctionName(point.mapem[0]);
    if (point.role === 'event') {
      return point.denm_origin != null && point.denm_sequence != null
        ? `${t('event')} · ${point.denm_origin}/${point.denm_sequence}` : t('event');
    }
    if (point.role === 'intersection' || point.intersection_id != null) {
      return point.intersection_id != null ? `${t('intersectionName')} ${point.intersection_id}` : t('infrastructure');
    }
    const type = Number(point.station_type) === 15 ? t('legendRsu') : t('stationPosition');
    return point.station_id != null ? `${type} · ${point.station_id}` : type;
  }

  private explore(points: Observation[]): void {
    if (!points.length) return;
    const showChoice = this.mapChoices.hidden;
    const focused = this.root.activeElement;
    if (focused instanceof HTMLElement && !this.mapChoices.contains(focused)) this.returnMapFocus = focused;
    const multiple = points.length > 1;
    const heading = pairedLabel(points) ?? (multiple ? t(this.mode === 'observations' ? 'cluster' : 'positionCount', { count: points.length }) : this.markerHeading(points[0]));
    const pick = element('section', { className: 'pick map-overlay' });
    const title = element('h2', { text: heading });
    title.id = 'map-choice-title';
    pick.setAttribute('aria-labelledby', title.id);
    const close = this.closeControl(t('closeMapDetails'), () => this.surfaces.close('choices'));
    pick.append(element('div', { className: 'sheet-heading' }, title, close));
    const rows = element('div', { className: 'pick-rows' });
    if (multiple) {
      const search = input('search', '', { placeholder: t('searchMarkers'), 'aria-label': t('searchMarkers') });
      const entries = points.map(point => {
        const description = [this.markerHeading(point), point.message_type, point.packet_id, this.receiver(point.receiver), point.receiver, messageLabel(point)].join(' ').toLowerCase();
        return { description, row: this.markerSummary(point, true) };
      });
      const show = () => {
        const value = search.value.trim().toLowerCase();
        const matches = entries.filter(entry => entry.description.includes(value)).map(entry => entry.row);
        rows.replaceChildren(...(matches.length ? matches : [element('p', { className: 'empty', text: t('noMarkerMatches') })]));
      };
      search.addEventListener('input', show);
      show();
      pick.append(search);
    } else {
      rows.append(this.markerSummary(points[0], false));
    }
    pick.append(rows);
    this.clearLaneSelection();
    if (!multiple && this.layoutSource(points[0])) void this.showLanes(points[0]);
    this.mapChoices.replaceChildren(pick);
    this.mapChoices.hidden = false;
    if (showChoice) this.surfaces.open('choices', () => {
      this.mapChoices.hidden = true;
      this.clearLaneSelection();
      this.mapChoices.replaceChildren();
      if (this.returnMapFocus?.isConnected) this.returnMapFocus.focus({ preventScroll: true });
      else this.mapCanvas.querySelector<HTMLElement>('.map-stage')?.focus({ preventScroll: true });
      this.returnMapFocus = undefined;
    });
    (pick.querySelector<HTMLInputElement>('input') ?? rows.querySelector('button') ?? close).focus({ preventScroll: true });
  }

  private markerSummary(point: Observation, showHeading: boolean): HTMLElement {
    const provenance = point.role === 'ivi_reference' ? t('iviReferenceNote') : point.derived ? t('derived') : t('reportedPosition');
    const status = point.ivim && !['cancellation', 'negation'].includes(point.ivim.status) ? iviStatus(point.ivim) : null;
    const subtitle = [point.message_type, status, this.receiver(point.receiver),
      duration(point.received_us, this.hassState?.language)].filter(Boolean).join(' · ');
    const coordinates = `${point.latitude.toFixed(5)}, ${point.longitude.toFixed(5)}`;
    const summary = compactSummary(point, this.hassState?.language);
    const detail = `${coordinates} · ${provenance} · ${enumText(point.security)}`;
    const row = element('article', { className: 'pick-row' }, showHeading ? element('h3', { text: this.markerHeading(point) }) : null,
      element('p', {}, reportGlyph(point), subtitle), summary ? element('strong', { text: summary }) : null, element('p', { className: 'form-note', text: detail, title: this.time(point.received_us) }),
      point.message_type === 'SPATEM' ? signalGroups(point.signal_intersections, undefined, this.hassState?.language) : null);
    const actions = element('div', { className: 'toolbar pick-actions' }, button(t('open'), () => this.openPacket(point.packet_id), 'primary'));
    if (point.message_type === 'SPATEM' && point.station_id != null && point.intersection_id != null) {
      const intersection: TimelineIntersection = { intersection_id: point.intersection_id, region: point.region ?? null };
      const station = point.station_id;
      const note = element('p', { className: 'form-note' });
      note.setAttribute('role', 'status');
      const timeline = button(t('signalTimeline'), async () => {
        const active = this.effectiveFilters();
        const filters: Filters = { ...active, receiver: point.receiver, station_id: station, message_type: 'SPATEM',
          intersection_id: intersection.intersection_id, region: intersection.region ?? undefined,
          end_us: Math.min(active.end_us ?? Infinity, point.received_us + 1) };
        timeline.disabled = true;
        note.textContent = t('loading');
        try {
          const { items: [group] } = await this.call<Page<Group>>('groups', { filters, limit: 1 });
          if (!timeline.isConnected || this.surfaces.top !== 'choices') return;
          note.textContent = group ? '' : t('signalEmpty');
          if (group) this.openSignalTimeline(group, signalIntersectionName(intersection), filters, () => timeline, intersection);
        } catch (error) {
          note.textContent = errorText(error);
        } finally {
          timeline.disabled = false;
        }
      }, 'quiet');
      timeline.setAttribute('aria-haspopup', 'dialog');
      actions.append(timeline);
      row.append(note);
    }
    const fullTrail = this.fullTrailButton(point, point.packet_id);
    if (fullTrail) actions.append(fullTrail);
    const layout = this.layoutSource(point);
    if (layout) actions.append(button('Show layout', () => void this.showLanes(point)));
    if (point.message_type === 'MAPEM' && point.mapem?.[0] || point.message_type === 'SPATEM' && point.index != null) {
      actions.append(button('Explore intersection', () => this.openIntersection({
        id: point.packet_id, received_us: point.received_us, receiver: point.receiver,
        message_type: point.message_type ?? undefined, station_id: point.station_id, mapem: point.mapem, signal_intersections: point.signal_intersections,
      }, point.mapem?.[0]?.index ?? point.index!)));
    }
    const source = point.source_packet_id;
    if (source != null && point.derived) actions.append(button(t('sourceMapem'), () => this.openPacket(source)));
    const action = point.denm_origin != null && point.denm_sequence != null
      ? { denm_origin: point.denm_origin, denm_sequence: point.denm_sequence } : undefined;
    const related = action ?? (point.intersection_id != null ? { intersection_id: point.intersection_id }
      : point.station_id != null ? { station_id: point.station_id } : undefined);
    if (related) actions.append(button(t('relatedMessages'), () => {
      const { message_type: _message, station_id: _station, intersection_id: _intersection,
        denm_origin: _origin, denm_sequence: _sequence, ...previous } = this.filters;
      this.filters = { ...previous, receiver: point.receiver, ...related };
      this.switchTab('messages');
    }));
    row.append(actions);
    return row;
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
    const openSignals = new Set([...this.list.querySelectorAll<HTMLDetailsElement>('details[data-signal-row][open]')]
      .map(report => report.dataset.signalRow));
    const focusedSignal = this.root.activeElement?.closest<HTMLElement>('details[data-signal-row]')?.dataset.signalRow;
    this.list.replaceChildren(...entries);
    for (const report of this.list.querySelectorAll<HTMLDetailsElement>('details[data-signal-row]')) {
      report.open = openSignals.has(report.dataset.signalRow);
      if (focusedSignal && focusedSignal === report.dataset.signalRow) report.querySelector('summary')?.focus({ preventScroll: true });
    }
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
    const summary = compactSummary(packet, this.hassState?.language);
    return element('article', { className: 'packet-row' }, choose, packetBadge(packet),
      element('div', { className: 'row-body' }, element('strong', { text: summary ?? (packet.summary || label) }),
        element('p', { text: `${this.receiver(packet.receiver)} · ${label} · ${this.time(packet.received_us)}` }),
        summary && packet.error ? element('p', { text: packet.error.replaceAll('_', ' ') }) : null,
        packet.message_type === 'SPATEM' ? signalGroups(packet.signal_intersections, id, this.hassState?.language) : null,
        (packet.mapem?.length ?? 0) > 1 ? details('Intersections', element('ul', { className: 'intersection-lanes' },
          ...packet.mapem!.map(entry => element('li', { text: `${junctionName(entry)} · ${junctionCounts(entry, this.hassState?.language)}` })))) : null),
      element('span', { className: 'chip', text: enumText(packet.state) }), this.fullTrailButton(packet, packet.id), inspect);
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
      this.pendingMapFit = true;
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
    const filters = (): Filters => ({ ...this.effectiveFilters(), receiver: row.receiver,
      station_id: row.station_id ?? undefined, message_type: row.message_type });
    const summary = compactSummary(row, this.hassState?.language);
    const head = element('div', { className: 'group-head' }, packetBadge(row),
      element('div', { className: 'row-body' }, element('strong', { text: label }), element('p', { text: summary ? `${t('latestReport')} · ${summary}` : row.summary || '' }),
        summary && row.error ? element('p', { text: row.error.replaceAll('_', ' ') }) : null,
        element('p', { text: t('dateTime', { start: this.time(row.first_received_us), end: this.time(row.last_received_us) }) }),
        row.message_type === 'SPATEM' ? signalGroups(row.signal_intersections, key, this.hassState?.language) : null),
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
        const result = await this.call<Page<Packet>>('list', { filters: filters(), limit: PAGE, cursor });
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
    head.append(show);
    if (row.message_type === 'SPATEM') {
      const timeline = button(t('signalTimeline'), () => this.openSignalTimeline(row, label, filters(), () =>
        [...this.list.querySelectorAll<HTMLButtonElement>('[data-timeline-key]')]
          .find(button => button.dataset.timelineKey === key)), 'quiet');
      timeline.dataset.timelineKey = key;
      timeline.setAttribute('aria-haspopup', 'dialog');
      head.append(timeline);
    }
    if (row.mapem?.length === 1) {
      const index = row.mapem[0].index;
      head.append(button('Explore intersection', () => this.openIntersection(row, index), 'quiet'));
    }
    const fullTrail = this.fullTrailButton(row, row.id);
    if (fullTrail) head.append(fullTrail);
    head.append(button(t('open'), () => this.openPacket(row.id), 'quiet'));
    return element('article', { className: 'group-row' }, head, expansion);
  }

  private openSignalTimeline(row: Group, label: string, filters: Filters, opener: () => HTMLButtonElement | undefined,
    intersection?: TimelineIntersection): void {
    const clock = new Intl.DateTimeFormat(this.hassState?.language, {
      timeZone: this.hassState?.config?.time_zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    this.surfaces.open('signals', () => {
      this.timeline.dismiss();
      opener()?.focus({ preventScroll: true });
    });
    this.timeline.open(row, label, filters, value => this.replayTime(value), value => clock.format(value / 1000), intersection,
      (packet, entry, cursor, group) => this.openIntersection(packet, entry, cursor, group, {
        ...filters, start_us: Math.max(filters.start_us ?? 0, row.first_received_us),
        end_us: Math.min(filters.end_us ?? Infinity, row.last_received_us + 1),
      }), this.hassState?.language);
  }

  private openIntersection(packet: Packet, index: number, cursor?: number, group?: number, scope = this.effectiveFilters()): void {
    const opener = this.root.activeElement;
    this.surfaces.open('intersection', () => {
      this.intersectionExplorer.dismiss();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    });
    this.intersectionExplorer.open({
      packetId: packet.id, index, received: packet.received_us, isMapem: packet.message_type === 'MAPEM',
      cursor, group, station: packet.station_id, snapshot: packet.signal_intersections?.find((entry, ordinal) => (entry.index ?? ordinal) === index),
      scope, name: packet.mapem?.find(entry => entry.index === index)?.name ?? undefined,
    }, this.status?.settings ?? {});
  }

  private layoutSource(point: Observation): { packet_id: Id; index: number } | undefined {
    if (point.message_type === 'MAPEM' && point.mapem?.length === 1) {
      return { packet_id: point.packet_id, index: point.mapem[0].index };
    }
    if (point.derived && point.source_packet_id != null && point.source_index != null) {
      return { packet_id: point.source_packet_id, index: point.source_index };
    }
    return undefined;
  }

  private async showLanes(point: Observation): Promise<void> {
    this.clearFullTrail();
    const source = this.layoutSource(point);
    if (!source) return;
    if (source.packet_id === this.laneSource?.packet_id && source.index === this.laneSource.index) return;
    this.clearLaneSelection();
    const serial = this.laneSelection;
    this.laneSource = source;
    this.laneFeedback.hidden = false;
    this.laneFeedback.replaceChildren(element('span', { text: 'Loading lane layout…' }));
    try {
      if (point.derived && point.index != null) {
        const window = await this.call<SignalWindow>('intersection_signals', {
          packet_id: String(point.packet_id), index: point.index, start_us: point.received_us, end_us: point.received_us + 1,
          sender: point.station_id ?? undefined, since_us: point.received_us,
        });
        if (serial !== this.laneSelection) return;
        const match = window.items.find(item => String(item.packet_id) === String(point.packet_id));
        if (!match?.source) throw Error(match?.reason ?? 'No matched MAPEM layout is available for this report.');
        this.laneSource = { packet_id: match.source.packet_id, index: match.source.index };
      }
      const selected = this.laneSource;
      const report = await this.call<LayoutReport>('intersection', { ...selected, packet_id: String(selected.packet_id) });
      if (serial !== this.laneSelection) return;
      this.laneSource.layoutKey = report.layout.layout_key;
      this.laneSource.coverage = report.layout.lanes.filter(lane => lane.path.length).length;
      this.map.setLanes(report.layout, () => ({}));
      this.syncLaneFeedback();
    } catch (error) {
      if (serial !== this.laneSelection) return;
      this.clearLaneSelection();
      this.laneFeedback.hidden = false;
      this.laneFeedback.replaceChildren(this.loadError(error, () => void this.showLanes(point)));
    }
  }

  private async checkLaneSource(): Promise<void> {
    const source = this.laneSource;
    if (!source?.layoutKey) return;
    try {
      await this.call('intersection', { packet_id: String(source.packet_id), index: source.index, if_layout_key: source.layoutKey });
    } catch (error) {
      if (this.laneSource === source && ['unauthorized', 'not_found'].includes((error as { code?: string }).code ?? '')) {
        this.clearLaneSelection();
      }
    }
  }

  private syncLaneFeedback(): void {
    const source = this.laneSource;
    if (!source?.layoutKey) return;
    this.laneFeedback.replaceChildren(
      source.coverage && this.map.zoom < 17 ? button('Zoom to lanes', () => this.map.fitLanes())
        : element('span', { text: source.coverage ? 'Intersection layout selected' : 'No geographic lane paths available' }),
      button('Clear layout', () => this.clearLaneSelection(), 'quiet'));
  }

  private clearLaneSelection(): void {
    this.laneSelection++;
    this.laneSource = undefined;
    this.laneFeedback.hidden = true;
    this.laneFeedback.replaceChildren();
    this.map.setLanes();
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
    if (updateUrl) {
      if (!this.inspector.open) this.surfaces.open('inspector', () => this.dismissInspector(), this.packetLink(id).href);
      else window.history.replaceState(window.history.state, '', this.packetLink(id));
    }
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
        language: this.hassState?.language, canNotify: this.hassState?.user?.is_admin === true,
        destinations: () => this.destinations(), notify: (packetId, destination) => this.call('notify', { packet_id: String(packetId), destination }),
        explore: (report, index, group) => this.openIntersection(report, index, undefined, group),
        link: packetId => this.packetLink(packetId), open: packetId => this.openPacket(packetId),
      }));
    }, error => {
      if (serial !== this.packetSequence) return;
      if (error?.code === 'not_found') this.inspectorBody.replaceChildren(element('p', { className: 'empty', text: t('expired') }));
      else this.inspectorBody.replaceChildren(this.loadError(error, () => this.openPacket(id, false)));
    });
  }

  private closeInspector(updateUrl = true): void {
    if (updateUrl && this.surfaces.top === 'inspector') {
      this.surfaces.close('inspector');
      return;
    }
    if (updateUrl) window.history.replaceState(window.history.state, '', this.packetLink());
    this.dismissInspector();
  }

  private dismissInspector(): void {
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
