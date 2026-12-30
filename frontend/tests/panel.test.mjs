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
  res.writeHead(200, { 'Content-Type': 'text/html' });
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
const status = { recording: true, storage_bytes: 4096, free_bytes: 102400, receivers: [{ id: 'test-receiver', name: 'Lab' }], settings: { receiver_names: { 'test-receiver': 'Lab' }, retention_days: 30, reserve_mb: 50 } };
const hass = {
  language: 'en', config: { time_zone: 'Europe/Prague',
    ...(scenario.has('home') ? home : { config_source: 'default', latitude: 0, longitude: 0 }) },
  fetchWithAuth(path, options) { return fetch(path, { ...options, headers: { Authorization: 'Bearer fixture' } }); },
  connection: { async subscribeMessage(callback) { invalidate = callback; return () => { invalidate = undefined; }; } },
  async callWS(request) {
    window.requests.push(request);
    switch (request.type) {
      case 'its_g5/status': return status;
      case 'its_g5/map': {
        const observation = { ...packet.locations[0], packet_id: packet.id, received_us: packet.received_us, receiver: packet.receiver, message_type: packet.message_type, station_id: packet.station_id };
        if (request.bounds) {
          const [west, south, east, north] = request.bounds;
          if (observation.latitude < south || observation.latitude > north || observation.longitude < west || observation.longitude > east) return { items: [] };
        }
        return { items: [observation, { ...observation, packet_id: '3', message_type: 'MAPEM', role: 'intersection' }] };
      }
      case 'its_g5/groups': return { items: [group, positionless] };
      case 'its_g5/list': return { items: request.filters.station_id === 7 ? [packet] : [packet, positionless] };
      case 'its_g5/stations': return { items: [{ ...group, position: packet.locations[0], message_types: ['CAM'] }] };
      case 'its_g5/detail': if (request.packet_id === packet.id) return packet; throw { code: 'not_found' };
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
    const page = await browser.newPage({ viewport: { width: 385, height: 820 }, isMobile: true, hasTouch: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error));
    await page.goto(url);
    await page.getByText('Positionless packet').waitFor();
    await page.getByRole('button', { name: '2 observations', exact: true }).click();
    const mapChoices = page.locator('.pick');
    await mapChoices.getByText('MAPEM', { exact: false }).waitFor();
    await mapChoices.locator('.pick-row').filter({ hasText: 'CAM' }).getByRole('button', { name: 'Inspect packet', exact: true }).click();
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
    await page.getByRole('button', { name: 'Close packet inspector' }).click();
    await page.getByText('Positionless packet').waitFor();
    await page.goto(`${url}/packet/99`);
    await page.getByText('This packet has expired or is no longer in the archive.').waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  });
});

test('desktop filters, grouped expansion, stations, and settings', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, colorScheme: 'dark' });
    await page.goto(url);
    await page.getByRole('navigation').getByRole('button', { name: 'Messages' }).click();
    await page.getByText('Filters', { exact: true }).click();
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
    const tiles = page.locator('.map-tiles img');
    const openTileSettings = async () => {
      await nav.getByRole('button', { name: 'Settings' }).click();
      return page.locator('.settings-card').filter({ has: page.getByRole('heading', { name: 'Map tiles' }) });
    };
    await page.goto(url);
    await page.getByRole('link', { name: '© OpenStreetMap contributors' }).waitFor();
    await page.waitForFunction(() => Array.from(document.querySelector('its-g5-panel').shadowRoot.querySelectorAll('.map-tiles img')).some(image => image.naturalWidth > 0));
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
    assert.equal(await tiles.count(), 0);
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
    await page.locator('.map-credit').getByText('Custom tile credit').waitFor();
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
    await page.getByRole('button', { name: '2 observations', exact: true }).waitFor();
    assert.ok((await page.evaluate(() => window.requests)).some(request => request.type === 'its_g5/map' && !request.bounds));

    await page.goto(url);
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
    assert.equal(await page.getByRole('button', { name: '2 observations', exact: true }).count(), 0);
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--ha-color-fill-primary-loud-resting', '#7446a7');
      document.documentElement.style.setProperty('--app-header-background-color', '#302941');
      window.setThemeMode(true);
    });
    const tiles = page.locator('.default-tiles');
    assert.match(await tiles.evaluate(layer => getComputedStyle(layer).filter), /invert/);
    assert.equal(await page.getByRole('button', { name: 'Apply filters' }).evaluate(button => getComputedStyle(button).backgroundColor), 'rgb(116, 70, 167)');
    assert.equal(await page.locator('its-g5-panel header').evaluate(header => getComputedStyle(header).backgroundColor), 'rgb(48, 41, 65)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => window.setThemeMode(false));
    assert.equal(await tiles.evaluate(layer => getComputedStyle(layer).filter), 'none');
    await page.close();
  });
});
