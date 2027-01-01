import { MessageMetadata, Packet } from './contracts';
import { element } from './dom';
import { compass, roadEvents, stationTypes } from './message-labels';
import { junctionName, junctionSummary } from './intersection-layout';
import { iviSummary } from './ivi-report';
import { t } from './strings';

function eventName(event: NonNullable<MessageMetadata['denm']>): string {
  if (event.cause_code == null) return t('eventUnavailable');
  const cause = roadEvents[event.cause_code];
  if (!cause) return t('roadEventCode', { code: event.cause_code });
  const detail = event.subcause_code == null ? undefined : cause.details?.[event.subcause_code];
  return detail ? cause.qualify ? `${cause.name} · ${detail}` : detail : cause.name;
}

function termination(event: NonNullable<MessageMetadata['denm']>): 'cancellation' | 'negation' | undefined {
  if (event.termination === 'isCancellation') return 'cancellation';
  if (event.termination === 'isNegation') return 'negation';
  return undefined;
}

function stationName(type?: number | string | null): string | undefined {
  return type == null ? undefined : stationTypes[Number(type)] ?? t('stationTypeCode', { code: type });
}

function speedLabel(value: number | null | undefined, language?: string): string | undefined {
  if (value == null || value < 0 || value >= 16383) return undefined;
  if (value === 16382) return `≥ ${(value / 100).toLocaleString(language, { maximumFractionDigits: 2 })} m/s`;
  return `${(value * 0.036).toLocaleString(language, { maximumFractionDigits: 1 })} km/h`;
}

function headingLabel(value: number | null | undefined, language?: string): string | undefined {
  if (value == null || value < 0 || value >= 360) return undefined;
  return `${compass[Math.round(value / 45) % compass.length]} (${value.toLocaleString(language, { maximumFractionDigits: 1 })}°)`;
}

function validityLabel(seconds: number, language?: string): string {
  const minutes = seconds > 0 && seconds % 60 === 0;
  return new Intl.NumberFormat(language, {
    style: 'unit', unit: minutes ? 'minute' : 'second', unitDisplay: 'long',
  }).format(minutes ? seconds / 60 : seconds);
}

export function messageLabel(report: MessageMetadata): string | undefined {
  if (report.ivim) return iviSummary(report.ivim);
  if (report.mapem?.length) return report.mapem.map(junctionName).join(' · ');
  if (report.message_type === 'CAM') return stationName(report.station_type);
  if (report.message_type === 'DENM' && report.denm) {
    const ended = termination(report.denm);
    const name = eventName(report.denm);
    return ended ? [t(ended), report.denm.cause_code == null ? undefined : name].filter(Boolean).join(' · ') : name;
  }
  return undefined;
}

export function compactSummary(report: MessageMetadata, language?: string): string | undefined {
  if (report.mapem?.length) return junctionSummary(report.mapem, language);
  const name = messageLabel(report);
  if (report.message_type !== 'CAM' || Number(report.station_type) === 15) return name;
  const summary = [name, speedLabel(report.cam?.speed_cms, language),
    headingLabel(report.cam?.heading_deg, language)].filter(Boolean);
  return summary.length ? summary.join(' · ') : undefined;
}

export function messageDetail(packet: Packet, time: (value: number) => string, language?: string): HTMLElement | null {
  if (packet.message_type === 'MAPEM') return null;
  const name = messageLabel(packet);
  if (!name && !compactSummary(packet, language)) return null;
  const metrics = element('dl', { className: 'metrics' });
  const add = (label: string, value: string | number | null | undefined) => {
    if (value != null) metrics.append(element('div', {}, element('dt', { text: label }), element('dd', { text: String(value) })));
  };
  let note: string | undefined;
  if (packet.message_type === 'DENM' && packet.denm) {
    const event = packet.denm;
    const ended = termination(event);
    note = ended ? t(ended === 'cancellation' ? 'cancellationNote' : 'negationNote')
      : packet.station_id != null ? t('forwardedEvent', { station: packet.station_id }) : undefined;
    add(t('denmEventId'), event.origin != null && event.sequence != null ? `${event.origin} / ${event.sequence}` : undefined);
    add(t('causeCode'), event.cause_code);
    add(t('subcauseCode'), event.subcause_code);
    add(t('detectedAt'), event.detected_us == null ? undefined : time(event.detected_us));
    add(t('updatedAt'), event.updated_us == null ? undefined : time(event.updated_us));
    if (!ended && event.valid_until_us != null && event.validity_s != null) {
      add(t('eventValidity'), validityLabel(event.validity_s, language));
      add(t('eventValidUntil'), time(event.valid_until_us));
    }
  } else if (Number(packet.station_type) !== 15 && (packet.cam || (Number(packet.station_type) >= 3 && Number(packet.station_type) <= 11))) {
    const speed = speedLabel(packet.cam?.speed_cms, language);
    add(t('speed'), speed ?? t('speedUnavailable'));
    add(t('heading'), headingLabel(packet.cam?.heading_deg, language));
    const direction = packet.cam?.drive_direction;
    if (direction === 'forward' || direction === 'backward') add(t('driveDirection'), t(direction));
  }
  return element('section', { className: 'inspector-section report-detail' },
    element('h3', { text: t(packet.message_type === 'DENM' ? 'roadEvent' : 'stationReport') }),
    name ? element('strong', { text: name }) : null,
    note ? element('p', { text: note }) : null,
    metrics.childElementCount ? metrics : null);
}
