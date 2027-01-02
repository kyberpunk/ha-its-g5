import { Destination, FieldNode, Id, Packet } from './contracts';
import { button, details, element, labeled, select } from './dom';
import { errorText, textValue } from './format';
import { layoutInspector } from './intersection-layout';
import { iviDetail } from './ivi-report';
import { messageDetail } from './message-summary';
import { packetBadge } from './packet-badge';
import { signalIntersectionName } from './signal-groups';
import { SignalPredictions } from './signal-predictions';
import { enumText, t } from './strings';

export type ExportFormat = 'raw' | 'json' | 'pcap';

interface Actions {
  language?: string;
  time(value?: number): string;
  receiver(id: string): string;
  download(ids: Id[], format: ExportFormat): Promise<void>;
  destinations(): Promise<Destination[]>;
  canNotify: boolean;
  notify(id: Id, destination: string): Promise<{ called: boolean }>;
  link(id: Id): URL;
  open(id: Id): void;
  explore(packet: Packet, index: number, group?: number): void;
}

function metric(label: string, value: string): HTMLElement {
  return element('div', {}, element('dt', { text: label }), element('dd', { text: value }));
}

function field(node: FieldNode): HTMLDetailsElement {
  const readout = node.interpretation != null ? `${textValue(node.interpretation)}${node.unit ? ` ${node.unit}` : ''}` : textValue(node.value);
  const hasChildren = Boolean(node.children?.length);
  const summary = element('summary', {}, element('span', { className: 'field-name', text: node.name }), hasChildren ? null : element('span', { className: 'field-value', text: readout }));
  const disclosure = element('details', { className: 'field' }, summary);
  disclosure.dataset.path = node.path;
  disclosure.addEventListener('toggle', () => {
    if (!disclosure.open || disclosure.childElementCount > 1) return;
    if (!hasChildren || node.value != null) disclosure.append(element('div', { className: 'field-encoded' }, element('strong', { text: t('encoded') }), element('code', { text: textValue(node.value) })));
    if (node.description) disclosure.append(element('p', { className: 'field-description', text: node.description }));
    if (node.children?.length) disclosure.append(element('div', { className: 'field-children' }, ...node.children.map(field)));
  });
  return disclosure;
}

function tags(packet: Packet): HTMLElement {
  return element('div', { className: 'toolbar tags' }, packetBadge(packet), element('span', { className: 'chip', text: enumText(packet.state) }), element('span', { className: 'chip', text: enumText(packet.security) }));
}

function coordinates(packet: Packet, actions: Actions): HTMLElement | null {
  if (!packet.locations?.length) return null;
  return element('section', { className: 'inspector-section' }, element('h3', { text: t('coordinates') }),
    element('ul', { className: 'locations' }, ...packet.locations.map(location => {
      const label = location.role === 'ivi_reference' ? t('iviReference') : location.role === 'event' ? t('event')
        : location.role === 'intersection' ? t('infrastructure') : t('stationPosition');
      const provenance = location.derived ? ` · ${t('derived')}` : '';
      const row = element('li', { text: `${label} · ${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}${provenance}` });
      const source = location.source_packet_id;
      if (location.derived && source != null) {
        const link = element('a', { text: t('sourceMapem') });
        link.href = actions.link(source).href;
        link.addEventListener('click', event => {
          if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          event.preventDefault();
          actions.open(source);
        });
        row.append(' · ', link);
      }
      return row;
    })), packet.locations.some(location => location.role === 'ivi_reference')
      ? element('p', { className: 'form-note', text: t('iviReferenceNote') }) : null);
}

function sendForm(packet: Packet, actions: Actions): HTMLElement {
  const note = element('p', { className: 'form-note' });
  note.setAttribute('role', 'status');
  const destination = select([['', t('choose')]], '');
  const send = button(t('send'), () => {
    send.disabled = true;
    note.classList.remove('error');
    actions.notify(packet.id, destination.value).then(result => {
      if (!result.called) throw Error(t('invalidResponse'));
      note.textContent = t('notifyCalled');
    }).catch(error => {
      note.classList.add('error');
      note.textContent = errorText(error);
    }).finally(() => { send.disabled = !destination.value; });
  }, 'primary');
  send.disabled = true;
  destination.disabled = true;
  destination.addEventListener('change', () => { send.disabled = !destination.value; });
  const toggle = details(t('notify'), element('p', { className: 'preview', text: packet.notification_preview ?? [packet.message_type, actions.time(packet.received_us), actions.receiver(packet.receiver), packet.station_id, enumText(packet.security)].filter(value => value != null).join(' · ') }), element('div', { className: 'toolbar' }, labeled(t('destination'), destination), send), note);
  toggle.className = 'inspector-section';
  let loaded = false;
  toggle.addEventListener('toggle', () => {
    if (!toggle.open || loaded) return;
    loaded = true;
    note.textContent = t('loading');
    actions.destinations().then(items => {
      const options = select([['', t('choose')], ...items.map((item): [string, string] => [item.id, item.name ?? item.id])]);
      destination.replaceChildren(...options.children);
      destination.disabled = !items.length;
      note.textContent = items.length ? '' : t('noDestinations');
    }, error => {
      loaded = false;
      note.textContent = errorText(error);
    });
  });
  return toggle;
}

function downloads(packet: Packet, actions: Actions): HTMLElement {
  const note = element('p', { className: 'form-note' });
  note.setAttribute('role', 'status');
  const buttons = (['raw', 'json', 'pcap'] as const).map(format => {
    const control = button(t(format), () => {
      control.disabled = true;
      note.textContent = '';
      actions.download([packet.id], format).catch(error => {
        note.textContent = format === 'pcap' ? `${errorText(error)} ${t('pcapUnavailable')}` : errorText(error);
      }).finally(() => { control.disabled = false; });
    });
    if (format === 'pcap' && (packet.link_type == null || !packet.frame_length)) {
      control.disabled = true;
      control.title = t('pcapUnavailable');
    }
    return control;
  });
  const copy = button(t('copyLink'), () => {
    const url = actions.link(packet.id);
    if (!navigator.clipboard) { note.textContent = url.href; return; }
    navigator.clipboard.writeText(url.href).then(() => { note.textContent = t('linkCopied'); }, () => { note.textContent = url.href; });
  });
  return element('section', { className: 'inspector-section' }, element('h3', { text: t('download') }), element('div', { className: 'toolbar' }, ...buttons, copy), note);
}

export function packetView(packet: Packet, actions: Actions): HTMLElement {
  const tree = element('section', { className: 'inspector-section tree' }, element('h3', { text: t('protocolTree') }));
  if (packet.tree?.length) {
    for (const layer of packet.tree) {
      const section = field(layer);
      section.open = !/security|secured|1609[._ ]?2/i.test(`${layer.path} ${layer.name}`);
      tree.append(section);
    }
  } else tree.append(element('p', { text: t('noTree') }));
  const reveal = (path: string) => {
    let active: HTMLElement = tree;
    const ancestors = path.split('.');
    for (const [index] of ancestors.entries()) {
      const currentPath = ancestors.slice(0, index + 1).join('.');
      const section = active.querySelector<HTMLDetailsElement>(`[data-path="${CSS.escape(currentPath)}"]`);
      if (!section) break;
      section.open = true;
      section.dispatchEvent(new Event('toggle'));
      active = section;
    }
    const target = active.querySelector('summary') ?? tree.querySelector('h3');
    target?.scrollIntoView({ block: 'nearest' });
    if (target) {
      if (target.tagName !== 'SUMMARY') target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
  };
  const summary = packet.ivim_detail ? iviDetail(packet.ivim_detail, actions.time, reveal)
    : messageDetail(packet, actions.time, actions.language);
  return element('div', { className: 'packet-detail' }, tags(packet),
    summary ?? element('p', { className: 'packet-summary', text: packet.summary ?? t('noTree') }),
    packet.intersection_layouts?.length ? layoutInspector(packet.intersection_layouts, index => actions.explore(packet, index), actions.language) : null,
    packet.message_type === 'SPATEM' ? element('div', {}, ...(packet.signal_intersections ?? []).map((entry, ordinal) => {
      const index = entry.index ?? ordinal;
      const forecast = new SignalPredictions();
      forecast.show({ packet_id: packet.id, received_us: packet.received_us, clock: entry.clock, groups: entry.groups }, {
        time: actions.time, locale: actions.language, selected: entry.groups.length === 1 ? entry.groups[0].group : undefined,
        raw: packet.signal_details?.[String(index)], explore: group => actions.explore(packet, index, group),
      });
      return element('section', { className: 'inspector-section' },
        element('h3', { text: signalIntersectionName(entry) }),
        button(packet.signal_intersections?.length === 1 ? t('signalExploreIntersection') :
          t('signalExploreNamed', { id: entry.intersection_id }), () => actions.explore(packet, index)),
        forecast.root);
    })) : null,
    element('dl', { className: 'metrics packet-meta' },
      metric(t('receiver'), actions.receiver(packet.receiver)), metric(t('received'), actions.time(packet.received_us)), metric(t('timestampSource'), packet.timestamp_source ?? t('haReceive')),
      metric(t('station'), textValue(packet.station_id)), metric(t('length'), packet.byte_length == null ? t('noRecord') : t('bytes', { count: packet.byte_length })),
      metric(t('topic'), textValue(packet.topic)), metric(t('decoderVersion'), textValue(packet.version)), ...(packet.error ? [metric(t('error'), packet.error)] : [])),
    coordinates(packet, actions), downloads(packet, actions), actions.canNotify ? sendForm(packet, actions) : null, tree);
}
