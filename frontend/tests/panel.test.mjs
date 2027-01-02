import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { chromium } from 'playwright';

const panelBundle = await readFile(new URL('../../custom_components/its_g5/www/panel.js', import.meta.url));
const packet = {
  id: '9007199254740993',
  receiver: 'test-receiver',
  received_us: Date.now() * 1000,
  state: 'complete',
  security: 'signed_unverified',
  message_type: 'CAM',
  station_id: 7,
  summary: '<img src=x onerror=alert(1)> Test CAM',
  byte_length: 4,
  link_type: 105,
  frame_length: 4,
  notification_preview: 'CAM · Test reception',
  locations: [{ role: 'station', latitude: 50.08, longitude: 14.43 }],
  tree: [
    { name: 'Security', path: 'security', children: [{ name: 'signature', path: 'security.signature', value: '00' }] },
    { name: 'Facilities', path: 'facilities', children: [{ name: 'stationID', path: 'facilities.stationID', value: 7, description: 'Reported station identifier.' }] },
  ],
};
const positionless = { ...packet, id: '2', message_type: 'Unknown', station_id: null, summary: 'Positionless packet', locations: [] };
const group = { ...packet, count: 2, first_received_us: packet.received_us - 100, last_received_us: packet.received_us };
const home = { latitude: 47.37, longitude: 8.54 };
const device = { latitude: 48.21, longitude: 16.37, accuracy: 20 };
const tileImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=', 'base64');

function fixture(req, res) {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/panel.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(panelBundle);
    return;
  }
  if (path === '/original') { res.end(Buffer.from([0, 1, 0, 255])); return; }
  if (path.startsWith('/api/map_tiles/raster/')) {
    assert.equal(req.headers.authorization, 'Bearer fixture');
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(tileImage);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}</style>
<its-g5-panel></its-g5-panel><script type="module">
import '/panel.js';
const packet = ${JSON.stringify(packet)};
const group = ${JSON.stringify(group)};
const positionless = ${JSON.stringify(positionless)};
const home = ${JSON.stringify(home)};
const scenario = new URLSearchParams(location.search);
window.requests = [];
let invalidate;
window.invalidate = kind => invalidate?.({ kind });
const status = { recording: true, storage_bytes: 4096, free_bytes: 102400, receivers: [{ id: 'test-receiver', name: 'Lab' }],
  settings: { receiver_names: { 'test-receiver': 'Lab' }, retention_days: 30, reserve_mb: 50, use_default_tiles: !scenario.has('grid') } };
const observation = { ...packet.locations[0], packet_id: packet.id, received_us: packet.received_us, receiver: packet.receiver,
  message_type: packet.message_type, station_id: packet.station_id, security: packet.security };
const intersection = { ...observation, packet_id: '3', message_type: 'MAPEM', role: 'intersection', intersection_id: 42 };
const signalReports = [
  { intersection_id: 42, region: 3, groups: [{ group: 2, phase: 'protected-Movement-Allowed' }, { group: 1, phase: 'stop-And-Remain' }] },
  { intersection_id: 43, region: 3, groups: [{ group: 1, phase: 'dark' }] },
];
if (scenario.has('timeline-timing')) {
  signalReports[0].groups[0].timing = { earliest_ms: 9000, likely_ms: 12000, latest_ms: 15000 };
}
const derived = { ...intersection, packet_id: '4', message_type: 'SPATEM', latitude: 50.09, region: 3, role: 'intersection', derived: true,
  source_packet_id: '3', signal_intersections: signalReports.slice(0, 1) };
const testSummary = { index: 0, region: 3, intersection_id: 42, revision: 4, name: '<img> Test Junction',
  lane_count: 2, connection_count: 1, signal_group_count: 1, resolved_connection_count: 1, lane_types: { vehicle: 2 }, layout_key: 'fixture' };
const testLink = { from_lane: 1, to_lane: 2, maneuvers: ['Left'], signal_group: 1, connection_id: 5, target_status: 'local' };
const testLayout = { ...testSummary, reference_point: [50.09, 14.43], message_revision: 4, speed_limits: [], lanes: [
  { lane_id: 1, type: 'vehicle', directions: ['ingress'], maneuvers: [], path: [[50.09002, 14.43], [50.0903, 14.43]], connections: [testLink] },
  { lane_id: 2, type: 'vehicle', directions: ['egress'], maneuvers: [], path: [[50.08998, 14.43], [50.0897, 14.43]], connections: [] },
] };
const geometryTime = Math.floor((Date.now() * 1000 - 120_000_000) / 60_000_000) * 60_000_000 + 5_000_000;
const mapemPacket = { ...packet, id: '3', message_type: 'MAPEM', received_us: geometryTime, mapem: [testSummary],
  intersection_layouts: [testLayout], locations: [intersection] };
const testSignals = [1, 2, 6].map((offset, index) => ({ packet_id: String(800 + index), received_us: geometryTime + offset * 1e6,
  revision: 4, station_id: 53, groups: [{ group: 1, phase: index === 1 ? 'protected-Movement-Allowed' : 'stop-And-Remain' }],
  source: { packet_id: '3', index: 0, layout_key: 'fixture', station_id: 7 } }));
const predictionTime = geometryTime + 2e6;
const forecastGroup = { group: 1, phase: 'protected-Movement-Allowed', next_phase: 'protected-clearance',
  timing: { earliest_ms: 9000, likely_ms: 12000, latest_ms: 15000 } };
const forecastGroups = [forecastGroup, ...Array.from({ length: 14 }, (_, index) => ({
  group: index + 2, phase: index % 2 ? 'permissive-Movement-Allowed' : 'stop-And-Remain',
  timing: { earliest_ms: 5000 + index * 1000, latest_ms: 7000 + index * 1000 },
}))];
const forecastPacket = { ...packet, id: '9007199254741001', message_type: 'SPATEM', station_id: 53,
  receiver: 'test-receiver', received_us: predictionTime, signal_intersections: [{
    intersection_id: 42, region: 3, index: 0, revision: 4, groups: forecastGroups, clock: { moy: 2153, ms_in_minute: 10000 },
  }], signal_details: { 0: [{ group: 1, events: [
    { phase: forecastGroup.phase, marks: { minEndTime: 31990, likelyTime: 32020, maxEndTime: 32050, confidence: 5 } },
    { phase: forecastGroup.next_phase },
  ] }] } };
const forecastReports = [
  { packet_id: forecastPacket.id, received_us: predictionTime, groups: forecastGroups },
  { packet_id: '9007199254741002', received_us: predictionTime, groups: [{ ...forecastGroup,
    timing: { earliest_ms: 8000, likely_ms: 11000, latest_ms: 14000 } }] },
  { packet_id: '9007199254741003', received_us: predictionTime + 65e6, groups: [
    { group: 2, phase: 'stop-And-Remain', timing: { reason: 'missing_timing' } },
  ] },
].map(report => ({ ...report, revision: 4, station_id: 53, entry: 0, clock: forecastPacket.signal_intersections[0].clock,
  source: { packet_id: '3', index: 0, layout_key: 'fixture', station_id: 7 } }));
const signalPacket = { ...packet, id: derived.packet_id, message_type: 'SPATEM', summary: 'Synthetic signal timing',
  signal_intersections: signalReports };
const signalHistory = [signalPacket, ...[-1, -4, -8, -9, -10, -130].map((seconds, index) => ({
  ...signalPacket, id: String(21 - index), received_us: signalPacket.received_us + seconds * 1_000_000,
  signal_intersections: [{ ...signalReports[0], groups: [{ group: 1,
    phase: seconds >= -4 ? 'pre-Movement' : 'protected-Movement-Allowed' }] }],
}))];
const signalGroup = { ...group, ...signalPacket, count: signalHistory.length, first_received_us: signalHistory.at(-1).received_us };
const hazard = { ...observation, packet_id: '5', message_type: 'DENM', longitude: 14.49, role: 'event', denm_origin: 11, denm_sequence: 4 };
const points = scenario.has('positionless') ? [] : scenario.has('roles') || scenario.has('signals') ? [derived, hazard] : [observation, intersection];
const friendlyBus = { ...packet, station_type: 6, cam: { speed_cms: 650, heading_deg: 81, drive_direction: 'forward' } };
const stopped = { ...friendlyBus, id: '60', station_id: 8, station_type: 17, locations: [],
  cam: { speed_cms: 0, heading_deg: 0, drive_direction: 'backward' }, error: 'unrecognized_capture_trailer', state: 'partial' };
const roadworks = { ...packet, id: '61', message_type: 'DENM', locations: [],
  denm: { cause_code: 3, subcause_code: 1, origin: 0, sequence: 0, detected_us: packet.received_us - 8e6,
    updated_us: packet.received_us, validity_s: 120, valid_until_us: packet.received_us + 112e6 } };
const unknownEvent = { ...roadworks, id: '62', denm: { cause_code: 212, subcause_code: 7 } };
const cancelled = { ...roadworks, id: '63', denm: { origin: 0, sequence: 0, termination: 'isCancellation' } };
const friendlyPackets = [friendlyBus, stopped, roadworks, unknownEvent, cancelled];
const iviText = '<img src=x onerror=alert(1)> Příliš žluťoučký kůň ' + 'ž'.repeat(240);
const ivi = { ivi_id: 42, country: '0001111011', provider: 15, status: 'new', status_code: 0,
  timestamp_us: packet.received_us - 2500, item: { category: 'speed', maximum: 80, unit: 'km/h', applicableLanes: [2] } };
const sign = { ...ivi.item, catalogue: 'viennaConvention', code: { roadSignClass: 2, roadSignCode: 14, vcOption: 0 },
  conditions: true };
const iviPart = { applicableLanes: [2], direction: 0, relevanceZoneIds: [1], signs: [sign],
  text: [{ language: '0000000000', textContent: iviText }], tree_path: 'facilities.ivi' };
const iviPosition = { latitude: 50.08, longitude: 14.43, role: 'ivi_reference' };
const iviPacket = { ...packet, id: '70', message_type: 'IVIM', ivim: ivi, locations: [iviPosition],
  ivim_detail: { ...ivi, containers: [{ type: 'giv', parts: [iviPart] }] },
  tree: [{ name: 'Facilities', path: 'facilities', children: [{ name: 'ivi', path: 'facilities.ivi', value: 'decoded' }] }] };
const iviEnded = { ...ivi, status: 'cancellation', status_code: 2, item: undefined };
const iviCancellation = { ...iviPacket, id: '71', received_us: packet.received_us + 1, locations: [], ivim: iviEnded,
  ivim_detail: { ...iviEnded, item: ivi.item, containers: [{ type: 'giv', parts: [iviPart] }] } };
const iviVaried = { ...iviPacket, id: '72', received_us: packet.received_us - 1000, locations: [],
  ivim: { ...ivi, conflicting_speeds: true, speeds_vary_by_lane: true }, ivim_detail: undefined };
const iviHeader = { ...iviPacket, id: '73', state: 'partial', received_us: packet.received_us - 2000, summary: 'IVIM header',
  error: 'unsupported_facilities_version', locations: [], ivim: undefined, ivim_detail: undefined };
const iviPackets = [iviCancellation, iviPacket, iviVaried, iviHeader];
const matchesIvi = (row, filters) =>
  (!filters.message_type || filters.message_type === row.message_type) &&
  (!filters.receiver || filters.receiver === row.receiver) &&
  (filters.station_id == null || filters.station_id === row.station_id) &&
  (!filters.state || filters.state === row.state) &&
  (filters.start_us == null || filters.start_us <= row.received_us) &&
  (filters.end_us == null || filters.end_us > row.received_us);
if (scenario.has('ivim')) points.splice(0, points.length,
  { ...observation, ...iviPosition, packet_id: iviPacket.id, message_type: 'IVIM', ivim: ivi, state: 'complete' },
  ...(scenario.has('mixed') ? [observation] : []));
const palettePackets = [
  friendlyBus, { ...friendlyBus, id: '90', station_type: 15 }, roadworks,
  mapemPacket, signalPacket, { ...packet, id: '91', message_type: 'SREM' },
  iviPacket, { ...packet, id: '92', message_type: 'SSEM' }, positionless,
];
if (scenario.has('palette')) points.splice(0, points.length, ...palettePackets.slice(0, 7).map((report, index) => ({
  ...observation, packet_id: report.id, message_type: report.message_type, station_type: report.station_type,
  role: report.message_type === 'DENM' ? 'event' : report.message_type === 'IVIM' ? 'ivi_reference' : 'station',
  longitude: 14.40 + index * 0.015,
})));
if (scenario.has('cam-icons')) points.splice(0, points.length, ...[5, 6, 11, 10, 7, 8, 2, 0, 15].map((station_type, index) => ({
  ...observation, packet_id: String(400 + index), station_id: 400 + index, station_type,
  longitude: 14.35 + index * 0.02, heading: index === 1 || index === 7 ? 84 : null,
  received_us: observation.received_us - (index === 1 ? 31e6 : 0),
})));
if (scenario.has('friendly')) points.splice(0, points.length,
  { ...observation, cam: friendlyBus.cam, station_type: friendlyBus.station_type },
  { ...hazard, latitude: observation.latitude, longitude: observation.longitude, packet_id: roadworks.id, denm: roadworks.denm });
if (scenario.has('junction')) points.splice(0, points.length, { ...intersection, latitude: 50.09, region: 3, mapem: [testSummary], received_us: geometryTime });
if (scenario.has('signals-overlap')) points.push({ ...intersection, latitude: derived.latitude, region: derived.region, intersection_id: derived.intersection_id });
if (scenario.has('wide')) {
  for (let index = 0; index < 501; index++) points.push({ ...observation, packet_id: String(100 + index) });
  points.push({ ...intersection, packet_id: '25', latitude: 48.21, longitude: 16.37 });
}
let finishExtent;
let finishTrails;
let delayTrails = false;
let finishFullTrail;
window.finishFullTrail = () => finishFullTrail?.();
let denyMap = false;
window.delayTrails = () => { delayTrails = true; };
window.mapDelayed = () => Boolean(finishTrails);
window.finishTrails = () => { finishTrails?.(); finishTrails = undefined; };
window.denyMap = () => { denyMap = true; };
window.finishExtent = () => finishExtent?.();
const isVisible = (point, bounds) => {
  if (!bounds) return true;
  const [west, south, east, north] = bounds;
  return point.latitude >= south && point.latitude <= north &&
    (west <= east ? point.longitude >= west && point.longitude <= east : point.longitude >= west || point.longitude <= east);
};
const hass = {
  user: { id: scenario.get('user') || 'fixture-user', is_admin: !scenario.has('viewer') }, language: 'en', config: { time_zone: 'Europe/Prague',
    ...(scenario.has('home') ? home : { config_source: 'default', latitude: 0, longitude: 0 }) },
  fetchWithAuth(path, options) { return fetch(path, { ...options, headers: { Authorization: 'Bearer fixture' } }); },
  connection: { async subscribeMessage(callback) { invalidate = callback; return () => { invalidate = undefined; }; } },
  async callWS(request) {
    window.requests.push(request);
    switch (request.type) {
      case 'its_g5/status': return status;
      case 'its_g5/map': {
        const selected = points.filter(point => (request.filters.intersection_id == null ||
          request.filters.intersection_id === point.intersection_id) &&
          (!scenario.has('ivim') || matchesIvi(point, request.filters)));
        if (request.extent_only) {
          if (scenario.has('delayed')) await new Promise(resolve => { finishExtent = resolve; });
          const latitudes = selected.map(point => point.latitude);
          const longitudes = selected.map(point => point.longitude);
          return { items: [], extent: selected.length ? { south: Math.min(...latitudes), west: Math.min(...longitudes),
            north: Math.max(...latitudes), east: Math.max(...longitudes) } : null };
        }
        if (denyMap) throw { code: 'unauthorized', message: 'Map access was revoked.' };
        if (delayTrails && request.cam_trails) {
          delayTrails = false;
          await new Promise(resolve => { finishTrails = resolve; });
        }
        const visible = selected.filter(point => isVisible(point, request.bounds));
        const trail = request.cam_trails && visible.some(point => point.message_type === 'CAM')
          ? { trails: [{ receiver: packet.receiver, station_id: 7, segments: [[[50.079, 14.428], [50.08, 14.43]]] }],
            trails_truncated: true }
          : {};

        return { items: visible.slice(0, request.limit), total: visible.length, truncated: visible.length > request.limit,
          has_locations: selected.length > 0, has_positions: selected.length > 0, ...trail };
      }
      case 'its_g5/groups':
        if (scenario.has('ivim')) {
          const matches = iviPackets.filter(row => matchesIvi(row, request.filters));
          return { items: matches.length ? [{ ...group, ...matches[0], count: matches.length }] : [] };
        }
        if (scenario.has('palette')) return { items: palettePackets.map(report => ({ ...group, ...report })) };
        if (scenario.has('junction')) return { items: [{ ...group, ...mapemPacket }] };
        if (scenario.has('friendly')) return { items: friendlyPackets.map(packet => ({ ...group, ...packet })) };
        return { items: scenario.has('signals') ? [signalGroup] : [group, positionless] };
      case 'its_g5/list': {
        if (scenario.has('ivim')) {
          const matches = iviPackets.filter(row => matchesIvi(row, request.filters));
          const offset = request.cursor ? matches.findIndex(row => row.id === request.cursor[1]) + 1 : 0;
          const items = matches.slice(offset, offset + 2);
          return { items, cursor: offset + items.length < matches.length ? [items.at(-1).received_us, items.at(-1).id] : null };
        }
        if (scenario.has('palette')) return { items: palettePackets };
        if (scenario.has('friendly')) return { items: request.filters.station_id === 7 ? [friendlyBus] : friendlyPackets };
        if (!scenario.has('signals')) return { items: request.filters.station_id === 7 ? [packet] : [packet, positionless] };
        const { start_us = 0, end_us = Infinity } = request.filters;
        const matches = signalHistory.filter(packet => packet.received_us >= start_us && packet.received_us < end_us);
        const offset = request.cursor ? matches.findIndex(packet => packet.id === request.cursor[1]) + 1 : 0;
        const items = matches.slice(offset, offset + 3);
        return { items, cursor: offset + items.length < matches.length ? [items.at(-1).received_us, items.at(-1).id] : null };
      }
      case 'its_g5/stations': return { items: scenario.has('ivim')
        ? [{ ...group, ...iviPacket, message_types: ['IVIM'] }].filter(row => matchesIvi(row, request.filters))
        : [{ ...group, position: packet.locations[0], message_types: ['CAM'] }] };
      case 'its_g5/intersection': return { packet_id: '3', layout: testLayout };
      case 'its_g5/intersection_signals': {
        const reports = scenario.has('forecast') ? forecastReports : testSignals;
        const compare = report => report.received_us - request.cursor[0] ||
          (BigInt(report.packet_id) === BigInt(request.cursor[1]) ? 0 : BigInt(report.packet_id) < BigInt(request.cursor[1]) ? -1 : 1);
        if (request.direction) {
          const scoped = reports.filter(report => report.received_us >= request.start_us && report.received_us < request.end_us);
          return { adjacent: (request.direction === 'previous' ? scoped.findLast(report => compare(report) < 0)
            : scoped.find(report => compare(report) > 0)) ?? null };
        }
        const items = reports.filter(report => report.received_us >= request.start_us - 2e6 && report.received_us < request.end_us
          && (!request.cursor || compare(report) > 0));
        const count = scenario.has('forecast') ? 1 : items.length;
        return { items: items.slice(0, count), sender: 53, senders: [53], server_time_us: Date.now() * 1000,
          intersection_id: 42, region: 3, cursor: items.length > count ? [items[0].received_us, items[0].packet_id] : null };
      }
      case 'its_g5/cam_trail':
        if (scenario.has('delay-full-trail')) await new Promise(resolve => { finishFullTrail = resolve; });
        if (request.cursor) return {
          receiver: 'test-receiver', station_id: 7, snapshot_id: '101', cursor: null,
          segments: [[[50.077, 14.42], [50.078, 14.43], [50.08, 14.44]]],
        };
        return {
          receiver: 'test-receiver', station_id: 7, snapshot_id: '101', cursor: [request.start_us + 60e6, '50'],
          segments: [[[50.075, 14.412], [50.077, 14.42]]],
        };
      case 'its_g5/detail':
        if (scenario.has('forecast') && request.packet_id === forecastPacket.id) return forecastPacket;
        if (scenario.has('ivim') && iviPackets.some(row => row.id === request.packet_id)) {
          return iviPackets.find(row => row.id === request.packet_id);
        }
        if (scenario.has('junction') && request.packet_id === '3') return mapemPacket;
        if (scenario.has('friendly')) return friendlyPackets.find(packet => packet.id === request.packet_id);
        if (request.packet_id === packet.id) return packet;
        if (scenario.has('signals') && request.packet_id === derived.packet_id) return signalPacket;
        if (scenario.has('roles') && request.packet_id === derived.packet_id) {
          return { ...packet, id: derived.packet_id, message_type: 'SPATEM', summary: 'Synthetic signal timing', locations: [derived] };
        }
        if (scenario.has('roles') && request.packet_id === intersection.packet_id) {
          return { ...packet, id: intersection.packet_id, message_type: 'MAPEM', summary: 'Synthetic source geometry', locations: [intersection] };
        }
        throw { code: 'not_found' };
      case 'its_g5/destinations': return { items: [{ id: 'test', name: 'Fake destination' }] };
      case 'its_g5/notify': return { called: true };
      case 'its_g5/download': return { url: '/original', filename: 'original.bin' };
      case 'its_g5/configure': Object.assign(status.settings, request.settings); return status;
      case 'its_g5/delete': return request.confirm ? { deleted: 2, count: 2 } : { count: 2 };
      default: throw new Error(request.type);
    }
  },
};
document.querySelector('its-g5-panel').hass = hass;
window.setThemeMode = darkMode => { document.querySelector('its-g5-panel').hass = { ...hass, themes: { darkMode } }; };
</script>`);
}

async function runBrowser(work) {
  const server = createServer(fixture);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    browser = process.env.ITS_G5_TEST_CDP ? await chromium.connectOverCDP(process.env.ITS_G5_TEST_CDP) : await chromium.launch();
    await work(browser, `http://127.0.0.1:${server.address().port}/its-g5`);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
}

test('mobile map, packet inspection, notifications, and byte download', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error));
    await page.goto(url);
    await page.getByText('Positionless packet').waitFor();
    await page.getByLabel('Map mode').selectOption('observations');
    await page.getByRole('button', { name: '2 observations', exact: true }).click();
    const mapChoices = page.locator('.pick');
    await mapChoices.getByText(/MAPEM/).waitFor();
    await mapChoices.getByLabel('Find a report').fill('CAM');
    assert.equal(await mapChoices.locator('.pick-row').count(), 1);
    await mapChoices.getByRole('button', { name: 'Inspect packet', exact: true }).click();
    const inspector = page.getByRole('dialog');
    await inspector.getByText('Signed · unverified').waitFor();
    assert.ok(page.url().endsWith(`/packet/${packet.id}`));
    assert.equal(await inspector.getByText(packet.summary, { exact: true }).count(), 1);
    assert.equal(await inspector.locator('img').count(), 0);
    assert.equal(await inspector.locator('details[data-path="security"]').getAttribute('open'), null);
    await inspector.getByText('stationID', { exact: true }).click();
    await inspector.getByText('Reported station identifier.').waitFor();
    await inspector.getByText('Send notification', { exact: true }).click();
    await inspector.getByRole('combobox', { name: /Destination/ }).selectOption('test');
    await inspector.getByRole('button', { name: 'Send once', exact: true }).click();
    await inspector.getByText('Home Assistant accepted the notification call.').waitFor();
    const incoming = page.waitForEvent('download');
    await inspector.getByRole('button', { name: 'Original bytes' }).click();
    const download = await incoming;
    assert.equal(download.suggestedFilename(), 'original.bin');
    assert.deepEqual(await readFile(await download.path()), Buffer.from([0, 1, 0, 255]));
    await page.goBack();
    await inspector.waitFor({ state: 'hidden' });
    await expectFocus(mapChoices.getByRole('button', { name: 'Inspect packet' }));
    await page.keyboard.press('Escape');
    await mapChoices.waitFor({ state: 'hidden' });
    await expectFocus(page.getByRole('button', { name: '2 observations', exact: true }));
    await page.getByText('Positionless packet').waitFor();
    await page.goto(`${url}/packet/99`);
    await page.getByText('This packet has expired or is no longer in the archive.').waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  });
});

test('a read-only viewer can inspect and export a packet without admin controls', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(`${url}/packet/${packet.id}?grid&viewer`);
    const inspector = page.getByRole('dialog');
    await inspector.getByText('Signed · unverified').waitFor();
    assert.equal(await inspector.getByText('Send notification', { exact: true }).count(), 0);
    const incoming = page.waitForEvent('download');
    await inspector.getByRole('button', { name: 'Original bytes' }).click();
    assert.deepEqual(await readFile(await (await incoming).path()), Buffer.from([0, 1, 0, 255]));
    await inspector.getByRole('button', { name: 'Close packet inspector' }).click();
    await page.getByRole('region', { name: 'Packet observations map' }).waitFor();
    assert.equal(await page.getByRole('navigation').getByRole('button', { name: 'Settings' }).count(), 0);
    await page.getByRole('navigation').getByRole('button', { name: 'Messages' }).click();
    await page.getByText('Positionless packet').waitFor();
    await page.close();
  });
});

test('desktop filters, grouped expansion, stations, and settings', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, colorScheme: 'dark' });
    await page.goto(url);
    await page.getByRole('navigation').getByRole('button', { name: 'Messages' }).click();
    await page.locator('.filter-area summary').click();
    await page.getByLabel('Decode state').selectOption('complete');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await page.getByRole('button', { name: 'Show group CAM 7' }).click();
    await page.getByRole('button', { name: `Inspect packet ${packet.id}` }).waitFor();
    const requests = await page.evaluate(() => window.requests);
    assert.ok(requests.some(request => request.type === 'its_g5/list' && request.filters.station_id === 7 && request.filters.state === 'complete'));
    await page.getByRole('navigation').getByRole('button', { name: 'Stations' }).click();
    await page.getByRole('button', { name: 'Show on map' }).waitFor();
    await page.getByRole('navigation').getByRole('button', { name: 'Settings' }).click();
    await page.getByLabel('Retention period (days)').fill('10');
    await page.getByRole('button', { name: 'Save settings' }).first().click();
    await page.getByText('Settings saved.', { exact: true }).waitFor();
    assert.ok((await page.evaluate(() => window.requests)).some(request => request.type === 'its_g5/configure' && request.settings.retention_days === 10));
    await page.close();
  });
});

test('default tiles use the Home Assistant proxy and the grid disables tile requests', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage();
    const tileRequests = [];
    page.on('request', request => {
      if (request.url().includes('/api/map_tiles/raster/')) tileRequests.push(request.url());
    });
    const nav = page.getByRole('navigation');
    const map = page.getByRole('region', { name: 'Packet observations map' });
    const openTileSettings = async () => {
      await nav.getByRole('button', { name: 'Settings' }).click();
      return page.locator('.settings-card').filter({ has: page.getByRole('heading', { name: 'Map tiles' }) });
    };
    await page.goto(url);
    await page.getByRole('link', { name: '© OpenStreetMap contributors' }).waitFor();
    await map.locator('img').first().waitFor();
    await page.waitForFunction(() => Array.from(document.querySelector('its-g5-panel').shadowRoot.querySelectorAll('[aria-label="Packet observations map"] img')).some(image => image.naturalWidth > 0));
    assert.ok(tileRequests.length > 0);

    let settings = await openTileSettings();
    const source = settings.getByLabel('Map source');
    assert.equal(await source.inputValue(), 'default');
    await source.selectOption('grid');
    await settings.getByRole('button', { name: 'Save settings' }).click();
    await settings.getByText('Settings saved.').waitFor();
    const oldRequestCount = tileRequests.length;
    await nav.getByRole('button', { name: 'Map', exact: true }).click();
    await page.locator('.map-credit').getByText('Coordinate grid').waitFor();
    await page.getByRole('button', { name: 'Zoom out' }).click();
    assert.equal(await map.locator('img').count(), 0);
    assert.equal(tileRequests.length, oldRequestCount);

    settings = await openTileSettings();
    await settings.getByLabel('Map source').selectOption('custom');
    await settings.getByLabel('HTTPS tile URL template').fill('https://custom.example/{z}/{x}/{y}.png');
    await settings.getByLabel('Tile attribution').fill('Custom tile credit');
    await page.route('https://custom.example/**', route => route.fulfill({ contentType: 'image/png', body: tileImage }));
    await settings.getByRole('button', { name: 'Save settings' }).click();
    await settings.getByText('Settings saved.').waitFor();
    const customRequest = page.waitForRequest('https://custom.example/**');
    await nav.getByRole('button', { name: 'Map', exact: true }).click();
    assert.equal((await customRequest).headers().authorization, undefined);
    await page.getByText('Custom tile credit').waitFor();
    assert.equal(tileRequests.length, oldRequestCount);
    await page.goto(url + '?grid');
    await page.getByText('Coordinate grid').waitFor();
    await map.waitFor();
    assert.equal(tileRequests.length, oldRequestCount);
    await page.close();
  });
});

async function waitForLocalMap(page, { latitude, longitude }, maxWidth) {
  await page.waitForFunction(({ latitude, longitude, maxWidth }) => window.requests.some(request => {
    if (request.type !== 'its_g5/map' || !request.bounds) return false;
    const [west, south, east, north] = request.bounds;
    return west < longitude && longitude < east && south < latitude && latitude < north && east - west < maxWidth;
  }), { latitude, longitude, maxWidth });
}

test('default view uses Home Assistant or Prague when device location is blocked and still fits filtered points', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript(() => {
      window.locationRequests = 0;
      navigator.geolocation.getCurrentPosition = (_success, error) => {
        window.locationRequests++;
        error({ code: 1 });
      };
    });
    await page.goto(url + '?home');
    await waitForLocalMap(page, home, 0.5);
    assert.equal(await page.evaluate(() => window.locationRequests), 0);
    await page.getByRole('button', { name: 'My location' }).click();
    await page.getByText('Device location unavailable. Showing your Home Assistant location.', { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => window.locationRequests), 1);
    await page.getByRole('button', { name: 'Fit points' }).click();
    await page.getByRole('button', { name: '2 positions', exact: true }).waitFor();
    assert.ok((await page.evaluate(() => window.requests)).some(request => request.type === 'its_g5/map' && request.extent_only && !request.bounds));

    await page.goto(url + '?user=unconfigured-home');
    await waitForLocalMap(page, { latitude: 50.0755, longitude: 14.4378 }, 0.5);
    await page.getByRole('button', { name: 'My location' }).click();
    await page.getByText('Device location unavailable. Showing Prague as the default view.', { exact: false }).waitFor();
    await page.close();
  });
});

test('granted device location takes precedence and the Home Assistant theme controls colors', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, geolocation: device,
      permissions: ['geolocation'], colorScheme: 'light' });
    await page.goto(url + '?home');
    await waitForLocalMap(page, device, 0.14);
    assert.equal(await page.getByRole('button', { name: '2 positions', exact: true }).count(), 0);
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--ha-color-fill-primary-loud-resting', '#7446a7');
      document.documentElement.style.setProperty('--app-header-background-color', '#302941');
      window.setThemeMode(true);
    });
    const panel = page.locator('its-g5-panel');
    assert.equal(await panel.evaluate(node => getComputedStyle(node).colorScheme), 'dark');
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Apply filters' }).evaluate(button => getComputedStyle(button).backgroundColor), 'rgb(116, 70, 167)');
    assert.equal(await page.locator('its-g5-panel header').evaluate(header => getComputedStyle(header).backgroundColor), 'rgb(48, 41, 65)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => window.setThemeMode(false));
    assert.equal(await panel.evaluate(node => getComputedStyle(node).colorScheme), 'light');
    await page.close();
  });
});

async function expectFocus(control) {
  await control.evaluate(node => {
    if (node.getRootNode().activeElement !== node) throw Error(`Focus was not restored to ${node.textContent}`);
  });
}

async function currentViewport(page) {
  return page.evaluate(() => window.requests.filter(request => request.type === 'its_g5/map' && request.bounds).at(-1)?.bounds);
}

function center(bounds) {
  const [west, south, east, north] = bounds;
  return [(west + east) / 2, (south + north) / 2];
}

test('drawer and filter sheet remain usable on narrow landscape and close with Back or Escape', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 790, height: 390 }, isMobile: true, hasTouch: true });
    await page.goto(url + '?grid');
    const map = page.getByRole('region', { name: 'Packet observations map' });
    const drawer = page.getByRole('region', { name: 'Packets' });
    const filters = page.getByRole('button', { name: 'Filters', exact: true });
    await map.waitFor();
    assert.equal(await drawer.getAttribute('data-size'), 'preview');
    await drawer.getByRole('button', { name: 'Expand packet drawer' }).click();
    assert.equal(await drawer.getAttribute('data-size'), 'expanded');
    await page.goBack();
    assert.equal(await drawer.getAttribute('data-size'), 'preview');
    await expectFocus(drawer.getByRole('button', { name: 'Expand packet drawer' }));
    await drawer.getByRole('button', { name: 'Collapse packet drawer' }).click();
    assert.equal(await drawer.getAttribute('data-size'), 'collapsed');
    await drawer.getByRole('button', { name: 'Expand packet drawer' }).click();
    await filters.click();
    const sheet = page.getByRole('dialog', { name: 'Filters' });
    await sheet.getByLabel('Intersection ID').fill('42');
    await sheet.getByRole('button', { name: 'Apply filters' }).click();
    await sheet.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Filters (1)', exact: true }).waitFor();
    await page.getByRole('button', { name: /Intersection layout.*MAPEM/ }).click();
    const pick = page.getByRole('region', { name: 'Intersection 42' });
    await pick.getByRole('button', { name: 'Related messages' }).waitFor();
    await page.keyboard.press('Escape');
    await pick.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Expand map' }).click();
    await page.getByRole('button', { name: 'Exit expanded map' }).waitFor();
    await page.getByRole('button', { name: 'Exit expanded map' }).click();
    await page.getByRole('button', { name: 'Expand map' }).waitFor();
    assert.ok((await map.boundingBox()).height > 90);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.close();
  });
});

test('Fit points uses the full extent, and a delayed extent cannot undo a new pan', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.goto(url + '?grid&wide&delayed');
    await page.getByText('Showing 500 of 503 positions.').waitFor();
    const map = page.getByRole('region', { name: 'Packet observations map' });
    const fit = page.getByRole('button', { name: 'Fit points', exact: true });
    await fit.click();
    await page.waitForFunction(() => window.requests.some(request => request.extent_only));
    await map.press('ArrowRight');
    await page.waitForFunction(() => window.requests.filter(request => request.bounds).length > 1);
    const panned = await currentViewport(page);
    await page.evaluate(() => window.finishExtent());
    await page.getByText('Showing 500 of 503 positions.').waitFor();
    assert.deepEqual(await currentViewport(page), panned);
    await fit.click();
    await page.waitForFunction(() => window.requests.filter(request => request.extent_only).length === 2);
    await page.evaluate(() => window.finishExtent());
    await waitForLocalMap(page, device, 24);
    await page.close();
  });
});

test('a manually chosen viewport survives reload for the same Home Assistant user', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.goto(url + '?grid&user=owner');
    await waitForLocalMap(page, { latitude: 50.0755, longitude: 14.4378 }, 0.5);
    const map = page.getByRole('region', { name: 'Packet observations map' });
    const initial = await currentViewport(page);
    await map.press('ArrowRight');
    await map.press('ArrowRight');
    await page.waitForFunction(west => window.requests.some(request => request.bounds?.[0] > west + 0.02), initial[0]);
    const moved = await currentViewport(page);
    await page.reload();
    await page.waitForFunction(west => window.requests.some(request => request.bounds?.[0] > west + 0.02), initial[0]);
    assert.deepEqual(center(await currentViewport(page)), center(moved));
    await page.goto(url + '?grid&user=guest');
    await waitForLocalMap(page, { latitude: 50.0755, longitude: 14.4378 }, 0.5);
    assert.ok(Math.abs(center(await currentViewport(page))[0] - 14.4378) < 0.001);
    await page.goto(url + '?grid&user=owner');
    await page.getByRole('button', { name: 'Reset map view' }).click();
    await page.waitForFunction(() => window.requests.some(request => request.bounds && Math.abs((request.bounds[0] + request.bounds[2]) / 2 - 14.4378) < 0.001));
    await page.close();
  });
});

test('the coordinate grid distinguishes packets without coordinates from off-screen positions', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage();
    await page.goto(url + '?grid&positionless');
    await page.getByText('Packets received without usable positions.').waitFor();
    await page.getByText('Positionless packet').waitFor();
    await page.goto(url + '?grid&home');
    await page.getByText('No markers in this area.').waitFor();
    await page.close();
  });
});

test('derived positions link to source geometry and DENM reports open their action history', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.goto(url + '?grid&roles');
    const marker = page.getByRole('button', { name: /SPATEM.*Derived from MAPEM/ });
    await marker.click();
    const markerDetails = page.getByRole('region', { name: 'Intersection 42' });
    await markerDetails.getByText(/Derived from MAPEM.*Signed · unverified/).waitFor();
    await markerDetails.getByRole('button', { name: 'Inspect packet' }).click();
    const inspector = page.getByRole('dialog');
    await inspector.getByText('Synthetic signal timing').waitFor();
    await inspector.getByRole('link', { name: 'Source MAPEM' }).click();
    await inspector.getByText('Synthetic source geometry').waitFor();
    await inspector.getByRole('button', { name: 'Close packet inspector' }).click();
    await inspector.waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await markerDetails.waitFor({ state: 'hidden' });

    const viewport = await currentViewport(page);
    await page.getByRole('button', { name: /Event location.*DENM/ }).click();
    await page.getByRole('region', { name: /Event location.*11\/4/ }).getByRole('button', { name: 'Related messages' }).click();
    await page.waitForFunction(() => window.requests.some(request => request.type === 'its_g5/groups' &&
      request.filters.denm_origin === 11 && request.filters.denm_sequence === 4));
    assert.equal(await page.getByLabel('DENM originating station').inputValue(), '11');
    assert.equal(await page.getByLabel('DENM sequence number').inputValue(), '4');
    const requestCount = await page.evaluate(() => window.requests.length);
    await page.getByRole('navigation').getByRole('button', { name: 'Map', exact: true }).click();
    await page.waitForFunction(count => window.requests.slice(count).some(request => request.type === 'its_g5/map' && request.bounds), requestCount);
    assert.deepEqual(center(await currentViewport(page)), center(viewport));
    await page.close();
  });
});

test('SPATEM phases and timeline are visible in overlapping map reports and packet details', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.goto(url + '?grid&signals&signals-overlap');
    const pair = page.getByRole('button', { name: 'Intersection 42 · MAPEM layout and SPATEM signals · 2 positions' });
    assert.deepEqual(await pair.locator('svg').evaluateAll(nodes => nodes.map(node => node.dataset.glyph)), ['mapem', 'spatem']);
    await pair.click();
    const choices = page.getByRole('region', { name: 'Intersection 42 · MAPEM layout and SPATEM signals' });
    const marker = choices.getByRole('article').filter({ hasText: 'SPATEM' });
    const mapSummary = marker.locator('.signal-groups > summary');
    await mapSummary.getByText('2 reported groups', { exact: true }).waitFor();
    await mapSummary.getByText('1 stop', { exact: true }).waitFor();
    await mapSummary.getByText('1 green', { exact: true }).waitFor();
    await marker.getByText('Group 2 · Protected green', { exact: true }).waitFor({ state: 'hidden' });
    await mapSummary.click();
    await marker.getByText('Group 2 · Protected green', { exact: true }).waitFor();
    assert.equal(await marker.getByText('Intersection 43 · Region 3', { exact: true }).count(), 0);
    await marker.getByRole('button', { name: 'Inspect packet' }).click();
    const inspector = page.getByRole('dialog', { name: 'Packet 4' });
    await inspector.getByText('Intersection 43 · Region 3', { exact: true }).waitFor();
    await inspector.getByRole('button', { name: 'Close packet inspector' }).click();
    await inspector.waitFor({ state: 'hidden' });
    const open = marker.getByRole('button', { name: 'Signal timeline' });
    await open.click();
    const timeline = page.getByRole('dialog', { name: 'Signal timeline' });
    await timeline.getByRole('heading', { name: 'Intersection 42 · Region 3' }).waitFor();
    assert.equal(await timeline.getByRole('heading', { name: 'Intersection 43 · Region 3' }).count(), 0);
    const request = await page.evaluate(() => window.requests.find(request => request.type === 'its_g5/groups' && request.limit === 1));
    assert.equal(request.filters.region, 3);
    assert.equal(request.filters.intersection_id, 42);
    assert.equal(request.filters.end_us, packet.received_us + 1);
    await timeline.getByRole('button', { name: 'Close signal timeline' }).click();
    await timeline.waitFor({ state: 'hidden' });
    await expectFocus(open);

    await page.getByRole('navigation').getByRole('button', { name: 'Messages', exact: true }).click();
    const grouped = page.locator('.group-head .signal-groups');
    const summary = grouped.locator('summary');
    await summary.getByText('3 reported groups', { exact: true }).waitFor();
    await summary.getByText('1 dark', { exact: true }).waitFor();
    await summary.click();
    await grouped.getByText('Intersection 43 · Region 3', { exact: true }).waitFor();
    const requests = await page.evaluate(() => window.requests.length);
    await page.evaluate(() => window.invalidate('packets'));
    await page.waitForFunction(count => window.requests.slice(count).some(request => request.type === 'its_g5/groups'), requests);
    await grouped.getByText('Group 1 · dark', { exact: true }).waitFor();
    assert.equal(await grouped.getAttribute('open'), '');
    await page.getByRole('button', { name: 'Individual', exact: true }).click();
    await page.locator('.packet-row .signal-groups summary').getByText('3 reported groups', { exact: true }).waitFor();
    await page.close();
  });
});

test('grouped SPATEM timeline plots paged phases, gaps, and separate intersections', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
    await page.goto(url + '?grid&signals&viewer');
    const drawer = page.getByRole('region', { name: 'Packets' });
    await drawer.getByRole('button', { name: 'Expand packet drawer' }).click();
    await drawer.getByRole('button', { name: 'Signal timeline' }).click();
    const timeline = page.getByRole('dialog', { name: 'Signal timeline' });
    await timeline.getByRole('heading', { name: 'Intersection 43 · Region 3' }).waitFor();
    await page.keyboard.press('Escape');
    await timeline.waitFor({ state: 'hidden' });
    await page.getByRole('navigation').getByRole('button', { name: 'Messages' }).click();

    const open = page.getByRole('button', { name: 'Signal timeline' });
    await open.click();
    const first = timeline.locator('.timeline-intersection').filter({ hasText: 'Intersection 42 · Region 3' });
    const second = timeline.locator('.timeline-intersection').filter({ hasText: 'Intersection 43 · Region 3' });
    const groupOne = first.getByRole('listitem').filter({ hasText: 'Group 1' });
    await groupOne.getByText('Stop and remain').waitFor();
    await second.getByRole('listitem').getByText('dark').waitFor();
    assert.equal(await groupOne.locator('.timeline-segment.signal-green').count(), 1);
    const request = await page.evaluate(() => window.requests.find(request => request.type === 'its_g5/list' && request.cursor));
    assert.equal(request.filters.receiver, 'test-receiver');
    assert.equal(request.filters.station_id, packet.station_id);
    assert.equal(request.filters.message_type, 'SPATEM');

    const cursor = timeline.getByRole('slider', { name: /Read phases at/ });
    const selectTime = value => cursor.evaluate((input, value) => {
      input.value = String(value);
      input.dispatchEvent(new Event('input'));
    }, value);
    await selectTime(50_000);
    await groupOne.getByText('Protected green').waitFor();
    await selectTime(54_000);
    await groupOne.getByText('No report').waitFor();
    await selectTime(56_000);
    await groupOne.getByText('Pre-movement').waitFor();
    await cursor.press('Home');
    await groupOne.getByText('No report').waitFor();
    assert.equal(await timeline.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true);

    const earlier = timeline.getByRole('button', { name: 'Earlier' });
    await earlier.click();
    await timeline.getByText('No decoded signal phases in this window.').waitFor();
    await earlier.click();
    await groupOne.getByText('Protected green').waitFor();
    assert.equal(await earlier.isDisabled(), true);
    await timeline.getByRole('slider', { name: 'History window' }).press('End');
    await groupOne.getByText('Stop and remain').waitFor();
    await page.goBack();
    await timeline.waitFor({ state: 'hidden' });
    await expectFocus(open);
    await page.close();
  });
});

test('native map sharing defaults to private and requires mobile confirmation', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.goto(url + '?grid');
    await page.getByRole('navigation').getByRole('button', { name: 'Settings' }).click();
    const settings = page.locator('.settings-card').filter({ has: page.getByRole('heading', { name: 'Home Assistant Map' }) });
    const share = settings.getByRole('checkbox', { name: 'Share locations with Home Assistant' });
    const mobile = settings.getByRole('checkbox', { name: 'Mobile stations' });
    const confirmation = settings.getByRole('checkbox', { name: /I understand that mobile locations/ });
    const save = settings.getByRole('button', { name: 'Save settings' });
    await settings.getByText('Sharing is off.').waitFor();
    assert.equal(await share.isChecked(), false);
    assert.equal(await mobile.isDisabled(), true);
    for (const name of ['Roadside units', 'Intersections', 'Reported hazards']) {
      assert.equal(await settings.getByRole('checkbox', { name }).isChecked(), true);
    }
    await share.check();
    await mobile.check();
    await confirmation.waitFor();
    await save.click();
    assert.equal(await page.evaluate(() => window.requests.some(request => request.type === 'its_g5/configure')), false);
    await confirmation.check();
    await save.click();
    await settings.getByText('Shared locations (limit 100)').waitFor();
    const configured = await page.evaluate(() => window.requests.find(request => request.type === 'its_g5/configure'));
    assert.equal(configured.settings.native_map_enabled, true);
    assert.equal(configured.settings.native_map_mobile, true);
    assert.equal(configured.confirm_mobile, true);
    await share.uncheck();
    await save.click();
    await settings.getByText('Sharing is off.').waitFor();
    assert.equal(await page.evaluate(() => window.requests.filter(request => request.type === 'its_g5/configure').at(-1).settings.native_map_enabled), false);
    await page.close();
  });
});

test('friendly CAM and DENM reports share meaning across the drawer, map, messages and inspector', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true });
    await page.goto(`${url}?friendly&grid`);
    const busText = 'Bus · 23.4 km/h · E (81°)';
    await page.locator('.packet-drawer').getByText(`Latest report · ${busText}`, { exact: true }).waitFor();
    const pair = page.getByRole('button', { name: 'Vehicle and road event · 2 positions', exact: true });
    await pair.waitFor();
    assert.deepEqual(await pair.locator('svg').evaluateAll(nodes => nodes.map(node => node.dataset.glyph)), ['bus', 'event']);
    await pair.click();
    const sheet = page.locator('.pick');
    await sheet.getByText(busText, { exact: true }).waitFor();
    await sheet.getByText('Major roadworks', { exact: true }).waitFor();
    await sheet.getByLabel('Find a report').fill('roadworks');
    assert.equal(await sheet.locator('.pick-row').count(), 1);
    await sheet.getByRole('button', { name: 'Inspect packet' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: 'Road event' }).waitFor();
    await dialog.getByText('Major roadworks', { exact: true }).waitFor();
    await dialog.getByText('2 minutes', { exact: true }).waitFor();
    await dialog.getByText('0 / 0', { exact: true }).waitFor();
    await dialog.getByText('Signed · unverified').waitFor();
    assert.equal(await dialog.getByRole('heading', { name: 'Coordinates' }).count(), 0);
    await page.keyboard.press('Escape');
    await expectFocus(sheet.getByRole('button', { name: 'Inspect packet' }));
    await page.keyboard.press('Escape');

    await page.getByRole('navigation').getByRole('button', { name: 'Messages' }).click();
    await page.getByText(`Latest report · ${busText}`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Show group CAM 7' }).click();
    await page.locator('.group-expansion').getByText(busText, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Individual', exact: true }).click();
    await page.getByText('Station type 17 · 0 km/h · N (0°)', { exact: true }).waitFor();
    await page.getByText('unrecognized capture trailer', { exact: true }).waitFor();
    await page.getByText('Road event · Code 212', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Inspect packet 60', exact: true }).click();
    await dialog.getByRole('heading', { name: 'Station report' }).waitFor();
    await dialog.getByText('Backward', { exact: true }).waitFor();
    await dialog.getByText('0 km/h', { exact: true }).waitFor();
    await page.evaluate(() => window.setThemeMode(true));
    assert.equal(await dialog.locator('.report-detail').isVisible(), true);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Inspect packet 63', exact: true }).click();
    await dialog.getByText('The originating station cancelled this event report.').waitFor();
    assert.equal(await dialog.getByText('Validity window ends', { exact: true }).count(), 0);
  });
});

test('CAM trail filters apply on demand and late or denied map replies clear the layer', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true });
    await page.goto(`${url}?grid&viewer`);
    const trail = page.locator('.cam-trail');
    const filter = page.getByRole('button', { name: /^Filters(?: \(\d+\))?$/, exact: true });
    const sheet = page.getByRole('dialog', { name: 'Filters' });
    const toggle = sheet.getByRole('checkbox', { name: 'CAM trails' });
    const apply = sheet.getByRole('button', { name: 'Apply filters' });
    await page.getByRole('button', { name: '2 positions' }).waitFor();
    await filter.click();
    assert.equal(await toggle.isChecked(), false);
    await toggle.check();
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    await filter.click();
    assert.equal(await toggle.isChecked(), false);
    await toggle.check();
    const before = await page.evaluate(() => window.requests.length);
    await apply.click();
    await trail.waitFor();
    await page.getByText('CAM trails limited to 20 senders and 300 samples per sender.').waitFor();
    const enabled = await page.evaluate(before => window.requests.slice(before)
      .filter(request => request.type === 'its_g5/map'), before);
    assert.ok(enabled.some(request => request.bounds && request.cam_trails));
    assert.ok(enabled.every(request => !request.extent_only));

    await page.getByLabel('Map mode').selectOption('observations');
    await trail.waitFor();
    assert.ok(await page.evaluate(() => window.requests.some(request => request.mode === 'observations' && request.cam_trails)));
    await page.evaluate(() => { window.delayTrails(); window.invalidate('packets'); });
    await page.waitForFunction(() => window.mapDelayed());
    await filter.click();
    await toggle.uncheck();
    await apply.click();
    await trail.waitFor({ state: 'detached' });
    await page.evaluate(() => window.finishTrails());
    const navigation = page.getByRole('navigation');
    await navigation.getByRole('button', { name: 'Messages' }).click();
    await navigation.getByRole('button', { name: 'Map' }).click();
    await page.getByRole('button', { name: '2 observations' }).waitFor();
    assert.equal(await trail.count(), 0);
    await filter.click();
    await toggle.check();
    await apply.click();
    await trail.waitFor();
    await filter.click();
    await sheet.getByRole('button', { name: 'Clear filters' }).click();
    await trail.waitFor({ state: 'detached' });
    await filter.click();
    assert.equal(await toggle.isChecked(), false);
    await toggle.check();
    await apply.click();
    await trail.waitFor();
    await page.evaluate(() => { window.denyMap(); window.invalidate('packets'); });
    await page.getByText('Map access was revoked.').waitFor();
    assert.equal(await trail.count(), 0);
    assert.equal(await navigation.getByRole('button', { name: 'Settings' }).count(), 0);
  });
});

test('CAM trails stay empty when matching reports have no coordinates', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage();
    await page.goto(`${url}?grid&positionless`);
    await page.getByText('Packets received without usable positions.').waitFor();
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Filters' });
    await sheet.getByRole('checkbox', { name: 'CAM trails' }).check();
    await sheet.getByRole('button', { name: 'Apply filters' }).click();
    await page.waitForFunction(() => window.requests.some(request => request.cam_trails && request.bounds));
    await page.getByText('Packets received without usable positions.').waitFor();
    assert.equal(await page.locator('.cam-trail').count(), 0);
  });
});

test('Intersection Explorer starts at the MAPEM report and replays matched phases without moving the main map', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    await page.goto(url + '?grid&junction');
    await page.getByRole('button', { name: 'Fit points', exact: true }).click();
    await page.getByRole('button', { name: /Intersection layout.*MAPEM.*Test Junction/ }).tap();
    const sheet = page.getByRole('region', { name: '<img> Test Junction · Intersection 42' });
    await sheet.getByRole('button', { name: 'Explore intersection' }).waitFor();
    assert.equal(await sheet.locator('img').count(), 0);
    const previousBounds = await currentViewport(page);
    await page.getByRole('button', { name: 'Zoom to lanes' }).click();
    const map = page.locator('.map-canvas');
    await map.locator('.lane-path').first().waitFor({ state: 'attached' });
    await page.waitForFunction(previous => {
      const current = window.requests.findLast(request => request.type === 'its_g5/map' && request.bounds)?.bounds;
      return current && (!previous || current[2] - current[0] < previous[2] - previous[0]);
    }, previousBounds);
    const before = await currentViewport(page);
    await sheet.getByRole('button', { name: 'Explore intersection' }).click();
    const explorer = page.getByRole('dialog', { name: 'Intersection Explorer' });
    await explorer.getByText('2 of 2 lane paths available', { exact: false }).waitFor();
    await explorer.getByText('Group 1 · No report', { exact: true }).waitFor();
    await explorer.getByRole('button', { name: 'Connection diagram' }).click();
    await explorer.getByRole('combobox', { name: 'Signal group' }).selectOption('1');
    const scrub = explorer.getByRole('slider', { name: 'Replay cursor' });
    await scrub.evaluate(el => { el.value = '7000'; el.dispatchEvent(new Event('input')); });
    await explorer.getByText('Group 1 · Protected green', { exact: true }).waitFor();
    await explorer.locator('.junction-diagram').getByText('Protected green', { exact: true }).waitFor();
    await explorer.getByRole('button', { name: 'Lane layout', exact: true }).click();
    const selectedLanes = explorer.locator('.lane-selected');
    await selectedLanes.first().waitFor({ state: 'attached' });
    assert.equal(await selectedLanes.count(), 2);
    await scrub.evaluate(el => { el.value = '9000'; el.dispatchEvent(new Event('input')); });
    await explorer.getByText('Group 1 · No report', { exact: true }).waitFor();
    await explorer.getByRole('button', { name: 'Go live' }).click();
    await explorer.getByText(/^Live ·/).waitFor();
    await explorer.getByRole('button', { name: 'Original report' }).click();
    await explorer.getByText(/^Archive ·/).waitFor();
    await page.goBack();
    await explorer.waitFor({ state: 'hidden' });
    assert.deepEqual(center(await currentViewport(page)), center(before));
    assert.deepEqual(await page.evaluate(() => document.querySelector('its-g5-panel').shadowRoot.activeElement?.textContent),
      'Explore intersection');
    await page.close();
  });
});

test('packet badges share map colors with readable contrast in light and dark themes', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(url + '?palette&grid');
    await page.getByRole('button', { name: 'Fit points', exact: true }).click();
    const badges = page.locator('.packet-drawer .packet-type');
    for (const dark of [false, true]) {
      await page.evaluate(dark => window.setThemeMode(dark), dark);
      for (const type of ['cam', 'roadside', 'denm', 'mapem', 'spatem', 'srem', 'ivim']) {
        const marker = page.locator(`.g5-marker[data-traffic-color="${type}"]`);
        await marker.waitFor({ state: 'attached' });
        const label = page.locator(`.packet-drawer .packet-type[data-traffic-color="${type}"]`);
        assert.equal(await label.evaluate(node => getComputedStyle(node).color),
          await marker.evaluate(node => getComputedStyle(node).color));
      }
      const colors = await badges.evaluateAll(nodes => nodes.map(node => {
        const context = document.createElement('canvas').getContext('2d');
        function luminance(color) {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          const rgb = [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map(value => value / 255)
            .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
          return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
        }
        const { color, backgroundColor } = getComputedStyle(node);
        const values = [luminance(color), luminance(backgroundColor)].sort((a, b) => a - b);
        return { color, label: node.textContent, contrast: (values[1] + .05) / (values[0] + .05) };
      }));
      assert.equal(colors.length, 9);
      assert.equal(new Set(colors.map(item => item.color)).size, 9);
      for (const { label, contrast } of colors) assert(contrast >= 4.5, `${label}: ${contrast.toFixed(2)}:1`);
    }
    await page.close();
  });
});

test('GeoNetworking Beacon is available in the packet message-type filter', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(url + '?grid');
    await page.getByRole('button', { name: 'Filters', exact: true }).click();
    const filter = page.getByRole('dialog', { name: 'Filters' });
    await filter.getByRole('combobox', { name: 'Message type' }).selectOption({ label: 'GeoNetworking Beacon' });
    await filter.getByRole('button', { name: 'Apply filters' }).click();
    await page.waitForFunction(() => window.requests.some(request =>
      request.type === 'its_g5/groups' && request.filters.message_type === 'BEACON'));
    await page.close();
  });
});


test('full CAM trail pages the selected period and can be fitted or cleared', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
    await page.goto(url + '?friendly&grid');
    await page.getByRole('button', { name: 'Vehicle and road event · 2 positions', exact: true }).click();
    const sheet = page.locator('.pick');
    const full = sheet.getByRole('button', { name: 'Show full CAM trail' });
    assert.equal(await full.count(), 1);
    await full.click();
    await page.getByText('Full CAM trail · Station 7', { exact: true }).waitFor();
    await page.locator('.cam-trail-full').waitFor({ state: 'attached' });
    const [first, second] = await page.evaluate(() => window.requests.filter(request => request.type === 'its_g5/cam_trail'));
    assert.equal(first.packet_id, packet.id);
    assert.ok(first.end_us - first.start_us >= 60 * 60 * 1e6);
    assert.deepEqual(second.cursor, [first.start_us + 60e6, '50']);
    assert.equal(second.snapshot_id, '101');
    assert.equal(second.end_us, first.end_us);
    await page.getByRole('button', { name: 'Fit trail', exact: true }).click();
    await page.waitForFunction(() => window.requests.some(request => request.type === 'its_g5/map' && request.bounds &&
      request.bounds[0] <= 14.412 && request.bounds[2] >= 14.44));
    await page.getByRole('button', { name: 'Clear trail', exact: true }).click();
    await page.locator('.cam-trail-full').waitFor({ state: 'detached' });
    await page.close();
  });
});

test('clearing a loading CAM trail discards its pending response', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
    await page.goto(url + '?friendly&grid&delay-full-trail');
    await page.getByRole('button', { name: 'Vehicle and road event · 2 positions', exact: true }).click();
    await page.locator('.pick').getByRole('button', { name: 'Show full CAM trail' }).click();
    await page.waitForFunction(() => window.requests.some(request => request.type === 'its_g5/cam_trail'));
    await page.getByRole('button', { name: 'Clear trail', exact: true }).click();
    await page.evaluate(() => window.finishFullTrail());
    assert.equal(await page.locator('.cam-trail-full').count(), 0);
    assert.equal(await page.locator('.full-trail-feedback').isVisible(), false);
    await page.close();
  });
});

test('IVIM filters apply to the map, drawer, message history and stations', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    await page.goto(url + '?ivim&mixed&grid');
    const nav = page.getByRole('navigation');
    const filter = page.getByRole('dialog', { name: 'Filters' });
    const mapFilter = page.locator('.map-canvas').getByRole('button', { name: /^Filters/ });
    await page.getByRole('button', { name: '2 positions', exact: true }).click();
    await page.locator('.pick').getByText('IVIM reference point', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await mapFilter.click();
    await filter.getByRole('combobox', { name: 'Message type' }).selectOption('IVIM');
    await filter.getByRole('combobox', { name: 'Receiver' }).selectOption('test-receiver');
    await filter.getByLabel('Station ID', { exact: true }).fill('7');
    await filter.getByLabel('Decode state').selectOption('complete');
    await filter.getByLabel('Received').selectOption({ label: 'Last 24 hours' });
    await filter.getByRole('button', { name: 'Apply filters' }).click();
    const marker = page.getByRole('button', { name: /IVIM reference point · Speed limit 80 km\/h · Lane 2/ });
    await marker.waitFor();
    await page.getByRole('button', { name: 'Legend', exact: true }).click();
    await page.locator('.legend').getByText('IVIM reference point', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Legend', exact: true }).click();
    const drawer = page.locator('.packet-drawer');
    await drawer.getByText('Latest report · Cancellation · IVI 42', { exact: true }).waitFor();

    await nav.getByRole('button', { name: 'Messages' }).click();
    await page.getByRole('button', { name: 'Show group IVIM 7' }).click();
    await page.locator('.group-expansion').getByText('Speed limit 80 km/h · Lane 2', { exact: true }).waitFor();
    await page.locator('.group-expansion').getByRole('button', { name: 'Load more' }).click();
    await page.getByText('Speed limits vary by lane', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Individual', exact: true }).click();
    const cancellation = page.locator('.packet-row').filter({ hasText: 'Cancellation · IVI 42' });
    await cancellation.getByRole('checkbox').check();
    const exported = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export selection as PCAP' }).click();
    await exported;

    await nav.getByRole('button', { name: 'Stations' }).click();
    await page.getByRole('button', { name: 'Show on map' }).waitFor();
    const requests = await page.evaluate(() => window.requests);
    for (const type of ['map', 'groups', 'list', 'stations']) {
      assert.ok(requests.some(request => request.type === `its_g5/${type}` &&
        request.filters.message_type === 'IVIM' && request.filters.receiver === 'test-receiver' &&
        request.filters.state === 'complete' && request.filters.station_id === 7 &&
        request.filters.start_us && request.filters.end_us));
    }
    assert.ok(requests.some(request => request.type === 'its_g5/list' && request.cursor));
    assert.deepEqual(requests.find(request => request.type === 'its_g5/download').packet_ids, ['71']);

    await nav.getByRole('button', { name: 'Map', exact: true }).click();
    await mapFilter.click();
    await filter.getByRole('button', { name: 'Clear filters' }).click();
    await page.getByRole('button', { name: '2 positions', exact: true }).waitFor();
    await nav.getByRole('button', { name: 'Settings' }).click();
    const rule = page.locator('.rule');
    await page.getByRole('button', { name: 'Add rule' }).click();
    await rule.getByLabel('Destination').selectOption('test');
    await rule.getByLabel('IVIM', { exact: true }).check();
    await rule.locator('xpath=ancestor::form').getByRole('button', { name: 'Save settings' }).click();
    await page.getByText('Settings saved.', { exact: true }).waitFor();
    await nav.getByRole('button', { name: 'Messages' }).click();
    await nav.getByRole('button', { name: 'Settings' }).click();
    assert.equal(await rule.getByLabel('IVIM', { exact: true }).isChecked(), true);
    assert.equal(await rule.getByLabel('DENM', { exact: true }).isChecked(), false);
    assert.equal(await rule.getByLabel('Enabled', { exact: true }).isChecked(), false);
    await page.close();
  });
});

test('IVIM reference points and inspector support keyboard, touch and literal Unicode', async () => {
  await runBrowser(async (browser, url) => {
    for (const mobile of [false, true]) {
      const page = await browser.newPage({
        viewport: { width: mobile ? 360 : 1280, height: 850 }, isMobile: mobile, hasTouch: mobile,
        colorScheme: mobile ? 'dark' : 'light',
      });
      await page.goto(url + '?ivim&grid');
      await page.evaluate(dark => window.setThemeMode(dark), mobile);
      const marker = page.getByRole('button', { name: /IVIM reference point · Speed limit 80 km\/h · Lane 2/ });
      await marker.locator('[data-glyph=ivim]').waitFor();
      if (mobile) await marker.tap();
      else await marker.press('Enter');
      const pick = page.locator('.pick');
      await pick.getByRole('heading', { name: 'IVIM reference point' }).waitFor();
      await pick.getByText('Speed limit 80 km/h · Lane 2', { exact: true }).waitFor();
      await pick.getByRole('button', { name: 'Inspect packet' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('heading', { name: 'Road signs and information' }).waitFor();
      await dialog.getByText('Same direction', { exact: true }).waitFor();
      await dialog.getByText('Conditions apply', { exact: true }).waitFor();
      const text = dialog.locator('.ivi-text');
      assert.match(await text.textContent(), /^<img src=x onerror=alert\(1\)> Příliš žluťoučký kůň ž{240}$/);
      assert.equal(await text.locator('img').count(), 0);
      assert.ok(await dialog.locator('.ivi-detail').evaluate(node => node.scrollWidth <= node.clientWidth));
      await dialog.getByRole('button', { name: 'View protocol fields' }).click();
      await expectFocus(dialog.locator('[data-path="facilities.ivi"] > summary'));
      await dialog.getByRole('heading', { name: 'Protocol tree' }).waitFor();
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await page.getByRole('navigation').getByRole('button', { name: 'Messages' }).click();
      await page.getByRole('button', { name: 'Individual', exact: true }).click();
      await page.getByRole('button', { name: 'Inspect packet 71', exact: true }).click();
      await dialog.getByText('Cancellation · IVI 42', { exact: true }).waitFor();
      assert.equal(await dialog.getByText(/Speed limit 80/).count(), 0);
      assert.equal(await dialog.getByRole('heading', { name: 'Coordinates' }).count(), 0);
      await page.close();
    }
  });
});

test('recorded predictions preserve packet snapshots through ties, gaps, layout selection and a changed clock', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
    await page.goto(url + '/its-g5/packet/9007199254741001?grid&forecast');
    const inspector = page.getByRole('dialog', { name: 'Packet 9007199254741001' });
    const row = inspector.locator('.prediction-row').filter({ has: page.getByRole('button', { name: 'Group 1', exact: true }) });
    await row.getByText('Likely in 12 s · 9–15 s', { exact: true }).waitFor();
    assert.equal(await inspector.locator('.prediction-row').count(), 15);
    assert.equal(await inspector.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true);
    await page.setViewportSize({ width: 900, height: 900 });
    assert.equal(await inspector.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true);
    await page.setViewportSize({ width: 320, height: 800 });
    await row.getByRole('button', { name: 'Group 1', exact: true }).click();
    await inspector.getByText('Change likely in 12 s', { exact: true }).waitFor();
    await inspector.getByText('Timing details', { exact: true }).click();
    await inspector.getByText('Confidence code', { exact: true }).waitFor();
    await inspector.getByRole('button', { name: 'Explore group on layout' }).click();
    const explorer = page.getByRole('dialog', { name: 'Intersection Explorer' });
    const forecast = explorer.locator('.signal-predictions');
    await forecast.getByText(/Packet #9007199254741001/).waitFor();
    await forecast.getByText('Change likely in 12 s', { exact: true }).waitFor();
    await page.clock.setFixedTime(new Date(Date.now() + 366 * 86_400_000));
    await explorer.getByRole('button', { name: 'Next report' }).click();
    await forecast.getByText(/Packet #9007199254741002/).waitFor();
    await forecast.getByText('Change likely in 11 s', { exact: true }).waitFor();
    const scrub = explorer.getByRole('slider', { name: 'Replay cursor' });
    const seek = ms => scrub.evaluate((input, value) => {
      input.value = String(value); input.dispatchEvent(new Event('input'));
    }, ms);
    await seek(8000);
    await forecast.getByText('Change likely in 11 s', { exact: true }).waitFor();
    await seek(9000);
    await forecast.getByText(/Gap in recording/).waitFor();
    await explorer.getByRole('button', { name: 'Next report' }).click();
    await forecast.getByText(/Packet #9007199254741003/).waitFor();
    await forecast.getByText('Group 1 is absent from this packet.').waitFor();
    await forecast.getByRole('button', { name: 'Group 2', exact: true }).click();
    await forecast.getByText('No timing sent', { exact: true }).waitFor();
    await explorer.getByRole('button', { name: 'Next report' }).click();
    await explorer.getByText('End of selected recording.').waitFor();
    assert.equal(await explorer.getByRole('button', { name: 'Next report' }).isDisabled(), true);
    await explorer.getByRole('button', { name: 'Original report' }).click();
    await forecast.getByText(/Packet #9007199254741001/).waitFor();
    await forecast.getByRole('button', { name: 'Group 1', exact: true }).click();
    await forecast.getByText('Change likely in 12 s', { exact: true }).waitFor();
    await explorer.getByRole('button', { name: 'Go live' }).click();
    await forecast.waitFor({ state: 'hidden' });
    await page.close();
  });
});

test('the signal timeline switches to predictions at the same recording cursor', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1024, height: 800 } });
    await page.goto(url + '?grid&signals&timeline-timing');
    await page.getByRole('navigation').getByRole('button', { name: 'Messages' }).click();
    await page.getByRole('button', { name: 'Signal timeline', exact: true }).click();
    const timeline = page.getByRole('dialog', { name: 'Signal timeline' });
    const slider = timeline.getByRole('slider', { name: /Read phases at/ });
    const at = await slider.getAttribute('aria-valuetext');
    await timeline.getByRole('button', { name: 'Predictions at report', exact: true }).click();
    const forecast = timeline.locator('.timeline-predictions').filter({ hasText: 'Intersection 42 · Region 3' });
    await forecast.getByText('Likely in 12 s · 9–15 s', { exact: true }).waitFor();
    assert.equal(await slider.getAttribute('aria-valuetext'), at);
    await forecast.getByRole('button', { name: 'Group 2', exact: true }).click();
    await forecast.getByText('Change likely in 12 s', { exact: true }).waitFor();
    await timeline.getByRole('button', { name: 'Phase history', exact: true }).click();
    assert.equal(await slider.getAttribute('aria-valuetext'), at);
    await timeline.getByRole('button', { name: 'Predictions at report', exact: true }).click();
    await forecast.getByText('Change likely in 12 s', { exact: true }).waitFor();
    await slider.press('Home');
    await forecast.getByText('No report at this point in the recording.', { exact: true }).waitFor();
    await page.close();
  });
});

test('CAM map markers show reported vehicle types without losing heading or stale-position styling', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
    await page.goto(url + '?grid&cam-icons');
    await page.getByRole('button', { name: 'Fit points', exact: true }).click();
    const marker = label => page.getByRole('button', { name: new RegExp(label) });
    const types = [
      ['Passenger car', 'car'], ['Bus', 'bus'], ['Tram', 'tram'], ['Special vehicle', 'special-vehicle'],
      ['Light truck', 'light-truck'], ['Heavy truck', 'heavy-truck'], ['Cyclist', 'bicycle'],
      ['Unknown station type', 'heading'], ['Roadside unit', 'roadside'],
    ];
    for (const [label, kind] of types) {
      await marker(` · ${label} · `).locator(`svg[data-glyph="${kind}"]`).waitFor();
    }
    const bus = marker(' · Bus · ');
    assert.match(await bus.getAttribute('class'), /is-aging/);
    assert.equal(await bus.locator('.cam-marker-bearing').evaluate(node => node.style.transform), 'rotate(84deg)');
    assert.equal(await bus.locator('svg').evaluate(node => node.style.transform), '');
    assert.equal(await marker(' · Tram · ').locator('.cam-marker-bearing').count(), 0);
    await bus.click();
    await page.locator('.pick').locator('svg[data-glyph="bus"]').waitFor();
    await page.close();
  });
});

test('packet drawer follows the mouse before release and keeps its snap states', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
    await page.goto(url + '?grid');
    const drawer = page.getByRole('region', { name: 'Packets' });
    const grip = drawer.locator('.drawer-grip');
    const initial = await drawer.boundingBox();
    const handle = await grip.boundingBox();
    const x = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (const distance of [38, 84]) {
      await page.mouse.move(x, y - distance);
      const during = await drawer.boundingBox();
      assert.ok(Math.abs(during.y - (initial.y - distance)) <= 1, JSON.stringify(during));
      assert.equal(await drawer.getAttribute('data-size'), 'preview');
    }
    await page.mouse.up();
    assert.equal(await drawer.getAttribute('data-size'), 'expanded');
    assert.equal(await drawer.getAttribute('data-dragging'), null);
    await page.goBack();
    assert.ok(Math.abs((await drawer.boundingBox()).height - initial.height) <= 1);
    await grip.press('ArrowDown');
    assert.equal(await drawer.getAttribute('data-size'), 'collapsed');
    await grip.press('ArrowUp');
    assert.equal(await drawer.getAttribute('data-size'), 'preview');
    await page.close();
  });
});

test('packet drawer follows a finger and restores its height on touch cancellation', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    await page.goto(url + '?grid');
    const drawer = page.getByRole('region', { name: 'Packets' });
    const handle = await drawer.locator('.drawer-grip').boundingBox();
    const initial = await drawer.boundingBox();
    const session = await page.context().newCDPSession(page);
    const touch = (type, distance) => session.send('Input.dispatchTouchEvent', {
      type, touchPoints: distance == null ? [] : [{ x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 + distance }],
    });
    await touch('touchStart', 0);
    for (const distance of [32, 63]) {
      await touch('touchMove', distance);
      await page.waitForFunction(target => {
        const panel = document.querySelector('its-g5-panel');
        const y = panel.shadowRoot.querySelector('.packet-drawer').getBoundingClientRect().y;
        return Math.abs(y - target) <= 1;
      }, initial.y + distance);
      assert.equal(await drawer.getAttribute('data-size'), 'preview');
    }
    await touch('touchCancel');
    assert.ok(Math.abs((await drawer.boundingBox()).height - initial.height) <= 1);
    assert.equal(await drawer.getAttribute('data-dragging'), null);
    await touch('touchStart', 0);
    await touch('touchMove', 68);
    await touch('touchEnd');
    assert.equal(await drawer.getAttribute('data-size'), 'collapsed');
    await page.close();
  });
});
