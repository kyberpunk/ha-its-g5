import { IntersectionLayout, IntersectionSummary, Lane, LaneConnection } from './contracts';
import { button, details, element, labeled, select } from './dom';

export function junctionName(summary: Pick<IntersectionSummary, 'intersection_id' | 'name'>): string {
  const identity = `Intersection ${summary.intersection_id}`;
  return summary.name ? `${summary.name} · ${identity}` : identity;
}

function count(value: number, label: string, language?: string): string {
  return `${value.toLocaleString(language)} ${label}${value === 1 ? '' : 's'}`;
}

export function junctionCounts(summary: IntersectionSummary, language?: string): string {
  return [count(summary.lane_count, 'lane', language), count(summary.connection_count, 'connection', language),
    count(summary.signal_group_count, 'signal group', language)].join(' · ');
}

export function junctionSummary(items: IntersectionSummary[], language?: string): string {
  if (items.length === 1) return `${junctionName(items[0])} · ${junctionCounts(items[0], language)}`;
  return `${count(items.length, 'intersection', language)} · ${count(items.reduce((sum, item) => sum + item.lane_count, 0), 'lane', language)}`;
}

const laneTypes: Record<string, string> = {
  vehicle: 'Vehicle', crosswalk: 'Crosswalk', bikeLane: 'Cycle lane', sidewalk: 'Sidewalk',
  median: 'Median', striping: 'Striping', trackedVehicle: 'Rail', parking: 'Parking',
};

export function laneName(lane: Lane): string {
  return lane.name ? `Lane ${lane.lane_id} · ${lane.name}` : `Lane ${lane.lane_id}`;
}

export function targetName(link: LaneConnection): string {
  if (link.remote_intersection) return `Lane ${link.to_lane} · ${junctionName(link.remote_intersection)} (remote)`;
  return `Lane ${link.to_lane}${link.target_status === 'local' ? '' : ` (${link.target_status})`}`;
}

export function groupName(group: number | null): string {
  if (group == null) return 'Group unspecified';
  if (group === 0) return 'Group 0 (unavailable)';
  if (group === 255) return 'Group 255 (free flow)';
  return `Group ${group}`;
}

export function layoutFacts(layout: IntersectionLayout, language?: string): HTMLElement {
  const coverage = layout.lanes.filter(lane => lane.path.length).length;
  return element('div', { className: 'layout-facts' },
    element('p', { text: `${junctionCounts(layout, language)} · ${layout.resolved_connection_count} resolved locally` }),
    element('p', { text: `${coverage} of ${layout.lane_count} lane paths available · ${Object.entries(layout.lane_types)
      .map(([type, value]) => `${laneTypes[type] ?? type} ${value.toLocaleString(language)}`).join(' · ')}` }),
    element('p', { text: `${layout.region == null ? 'Region unspecified' : `Region ${layout.region}`} · Intersection revision ${layout.revision} · MAPEM issue ${layout.message_revision}` }),
    layout.lane_width_cm == null ? null : element('p', { text: `Default lane width ${(layout.lane_width_cm / 100).toLocaleString(language)} m` }),
    ...layout.speed_limits.map(limit => element('p', { text: `${limit.type.replace(/([a-z])([A-Z])/g, '$1 $2')} · ${(limit.speed_cms * .036).toLocaleString(language, { maximumFractionDigits: 1 })} km/h` })));
}

export function laneNotes(lane: Lane): string {
  return [laneTypes[lane.type] ?? lane.type, ...lane.directions,
    lane.ingress_approach == null ? null : `Ingress approach ${lane.ingress_approach}`,
    lane.egress_approach == null ? null : `Egress approach ${lane.egress_approach}`,
    lane.maneuvers.length ? `Lane permissions: ${lane.maneuvers.join(', ')}` : null, lane.path_reason,
  ].filter(Boolean).join(' · ');
}

export function layoutInspector(layouts: IntersectionLayout[], explore: (index: number) => void, language?: string): HTMLElement {
  const body = element('div');
  const picker = select(layouts.map(layout => [String(layout.index), `${junctionName(layout)} (entry ${layout.index + 1})`]), String(layouts[0].index));
  const draw = () => {
    const layout = layouts.find(value => value.index === Number(picker.value)) ?? layouts[0];
    const lanes = element('ul', { className: 'intersection-lanes' }, ...layout.lanes.map(lane =>
      element('li', {}, element('strong', { text: laneName(lane) }), element('p', { text: laneNotes(lane) }),
        ...lane.connections.map(link => element('p', { text: [
          `To ${targetName(link)}`, groupName(link.signal_group), ...link.maneuvers,
          link.connection_id == null ? null : `Connection ${link.connection_id}`,
          link.restriction_class == null ? null : `Restriction class ${link.restriction_class}`,
        ].filter(Boolean).join(' · ') })),
        lane.connections.length ? null : element('p', { text: 'No connections reported' }))));
    body.replaceChildren(element('strong', { text: junctionName(layout) }), layoutFacts(layout, language),
      button('Explore intersection', () => explore(layout.index), 'primary'), details('Lane connections', lanes));
  };
  picker.addEventListener('change', draw);
  draw();
  return element('section', { className: 'inspector-section intersection-inspector' },
    element('h3', { text: 'Intersection layout' }), layouts.length > 1 ? labeled('Intersection', picker) : null, body);
}
