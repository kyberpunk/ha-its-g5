import { IvimDetail, IvimItem, IvimScope, IvimSummary } from './contracts';
import { button, element } from './dom';
import { t } from './strings';

function lanes(values: number[] = []): string {
  return values.map(lane => {
    if (lane === -1) return t('iviOffRoad');
    if (lane === 0) return t('iviInner');
    if (lane === 14) return t('iviOuter');
    return t('iviLane', { lane });
  }).join(', ');
}

const laneStatuses = ['Lane open', 'Lane closed', 'Merge right', 'Merge left', 'Merge left or right',
  'Lane provisionally open', 'Lane diverging'];

function laneStatus(value: number): string {
  return laneStatuses[value] ?? `Lane status ${value}`;
}

function itemLabel(item: IvimItem): string {
  if (item.category === 'end_speed') return t('iviEndSpeed');
  if (item.category === 'lane' && item.laneStatus != null) return laneStatus(item.laneStatus);
  if (item.category === 'text' && item.text) return item.text;
  if (item.category === 'speed' && item.unit) {
    if (item.minimum != null && item.maximum != null) {
      return t('iviRange', { speed: `${item.minimum}–${item.maximum} ${item.unit}` });
    }
    if (item.minimum != null) return t('iviMinimum', { speed: `${item.minimum} ${item.unit}` });
    if (item.maximum != null) return t('iviMaximum', { speed: `${item.maximum} ${item.unit}` });
  }
  return t('iviRoadSign');
}

export function iviStatus(report: IvimSummary): string {
  switch (report.status) {
    case 'new': return t('iviNew');
    case 'update': return t('iviUpdate');
    case 'cancellation': return t('cancellation');
    case 'negation': return t('negation');
    default: return t('iviUnknown', { code: report.status_code });
  }
}

export function iviSummary(report: IvimSummary): string {
  const id = t('iviId', { id: report.ivi_id });
  if (report.status === 'cancellation' || report.status === 'negation') return `${iviStatus(report)} · ${id}`;
  if (report.conflicting_speeds) return t(report.speeds_vary_by_lane ? 'iviLaneSpeeds' : 'iviSpeeds');
  if (!report.item) return `${t('iviReported')} · ${id}`;
  const item = report.item;
  return [itemLabel(item), lanes(item.applicableLanes), item.conditions ? t('iviConditions') : undefined]
    .filter(Boolean).join(' · ');
}

function metrics(rows: [string, string | number | undefined][]): HTMLElement {
  return element('dl', { className: 'metrics' }, ...rows
    .filter(([, value]) => value != null && value !== '')
    .map(([label, value]) => element('div', {}, element('dt', { text: label }), element('dd', { text: String(value) }))));
}

function scopeRows(part: IvimScope): [string, string | undefined][] {
  const directions = [t('iviSame'), t('iviOpposite'), t('iviBoth'), t('unknown')];
  return [
    [t('iviLanePositions'), lanes(part.applicableLanes)],
    [t('iviDirection'), part.direction == null ? undefined : directions[part.direction] ?? String(part.direction)],
    [t('iviRelevance'), part.relevanceZoneIds?.join(', ')],
    [t('iviDetection'), part.detectionZoneIds?.join(', ')],
    [t('iviAwareness'), part.driverAwarenessZoneIds?.join(', ')],
  ];
}

const containerNames: Record<string, string> = {
  glc: 'Geographic location', rcc: 'Road configuration', lac: 'Layout', avc: 'Automated vehicle',
  mlc: 'Map location', rsc: 'Road surface',
};

export function iviDetail(report: IvimDetail, time: (value: number) => string,
  reveal: (path: string) => void): HTMLElement {
  const terminated = report.status === 'cancellation' || report.status === 'negation';
  const date = (value?: number) => value == null ? undefined : time(value);
  const management = metrics([
    [t('iviProvider'), `${report.country} / ${report.provider}`],
    ['IVI ID', report.ivi_id],
    [t('iviStatus'), iviStatus(report)],
    [t('iviReportedAt'), date(report.timestamp_us)],
    [t('iviFrom'), date(report.valid_from_us)],
    [t('iviTo'), date(report.valid_to_us)],
  ]);
  const sections = report.containers.flatMap(container => {
    if (!container.parts) {
      return [element('div', { className: 'ivi-part' },
        element('strong', { text: Object.hasOwn(containerNames, container.type)
          ? containerNames[container.type] : container.type }),
        button(t('iviTree'), () => reveal(container.tree_path), 'quiet'))];
    }
    return container.parts.map(part => element('article', { className: 'ivi-part' },
      metrics([...scopeRows(part), [t('iviLaneStatus'), part.laneStatus == null ? undefined : laneStatus(part.laneStatus)],
        [t('iviType'), part.iviType], [t('iviPurpose'), part.iviPurpose]]),
      ...part.signs.map(sign => element('div', { className: 'ivi-sign' },
        element('strong', { text: terminated ? t('iviRoadSign') : itemLabel(sign) }),
        element('p', { className: 'form-note', text: `${sign.catalogue} · ${JSON.stringify(sign.code)}` }),
        ...(sign.category !== 'speed' || terminated ? (sign.speed_attributes ?? []).map(attribute =>
          element('p', { text: [t('iviAttributes'),
            attribute.minimum == null ? undefined : `Min ${attribute.minimum}`,
            attribute.maximum == null ? undefined : `Max ${attribute.maximum}`,
            attribute.unit ?? t('iviUnitCode', { code: attribute.unit_code })].filter(Boolean).join(' · ') })) : []),
        sign.conditions ? element('p', { text: t('iviConditions') }) : null)),
      ...part.text.map(entry => element('div', {},
        element('p', { className: 'ivi-text', text: entry.textContent }),
        element('p', { className: 'form-note', text: t('iviLanguage', { code: entry.language }) }))),
      part.conditions && !part.signs.length ? element('p', { text: t('iviConditions') }) : null,
      button(t('iviTree'), () => reveal(part.tree_path), 'quiet')));
  });
  return element('section', { className: 'inspector-section ivi-detail' },
    element('h3', { text: t('iviHeading') }), element('strong', { text: iviSummary(report) }),
    ...sections, management);
}
