import { MessageMetadata } from './contracts';
import { element } from './dom';
import { t } from './strings';

const messageColors = new Map([
  ['CAM', 'cam'],
  ['DENM', 'denm'],
  ['MAPEM', 'mapem'],
  ['SPATEM', 'spatem'],
  ['IVIM', 'ivim'],
  ['SREM', 'srem'],
  ['SSEM', 'ssem'],
]);

export function trafficColor(report: MessageMetadata): string {
  if (report.message_type === 'CAM' && Number(report.station_type) === 15) return 'roadside';
  return messageColors.get(report.message_type ?? '') ?? 'unknown';
}

export function packetBadge(report: MessageMetadata): HTMLSpanElement {
  const badge = element('span', { className: 'packet-type', text: report.message_type || t('unknown') });
  badge.dataset.trafficColor = trafficColor(report);
  return badge;
}
