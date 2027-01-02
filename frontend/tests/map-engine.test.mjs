import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const { outputFiles } = await build({
  absWorkingDir: frontend, bundle: true, write: false, format: 'esm', loader: { '.css': 'text' },
  stdin: { resolveDir: frontend, contents: `
    import { TrafficMap } from './src/map.ts';
    const host = document.querySelector('#fixture');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>.traffic-map { height:520px; --grid:white; --grid-line:grey; }</style>';
    window.stats = { viewports: [], requests: [], aborts: [], created: [], revoked: [], choices: [] };
    window.user = new URLSearchParams(location.search).get('user');
    const createUrl = URL.createObjectURL.bind(URL);
    const revokeUrl = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = createUrl(blob); stats.created.push(url); return url; };
    URL.revokeObjectURL = url => { stats.revoked.push(url); revokeUrl(url); };
    const map = new TrafficMap(() => stats.viewports.push(map.bounds()),
      points => stats.choices.push(points.map(point => point.packet_id)),
      (path, signal) => {
        stats.requests.push(path);
        return fetch(path, { headers: { Authorization: 'Bearer fixture' }, signal }).then(response => {
          signal.addEventListener('abort', () => stats.aborts.push(path), { once: true });
          return response;
        }, error => {
          if (signal.aborted) stats.aborts.push(path);
          throw error;
        });
      });
    window.engine = map;
    map.setStorageScope(window.user);
    map.setHome(50.0755, 14.4378);
    root.append(map.root);
    map.mount();
    map.configure({ use_default_tiles: false });
  ` },
});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=', 'base64');

async function runBrowser(work) {
  let tileMode = 'fail';
  let serverRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === '/fixture.js') {
      response.setHeader('content-type', 'text/javascript');
      response.end(outputFiles[0].text);
    } else if (request.url.startsWith('/api/map_tiles/raster/')) {
      serverRequests++;
      if (request.headers.authorization !== 'Bearer fixture') { response.writeHead(401).end(); return; }
      if (tileMode === 'fail') response.writeHead(503).end();
      else if (tileMode === 'success') response.writeHead(200, { 'content-type': 'image/png' }).end(png);
    } else {
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}</style><div id="fixture"></div><script type="module" src="/fixture.js"></script>');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    browser = process.env.ITS_G5_TEST_CDP ? await chromium.connectOverCDP(process.env.ITS_G5_TEST_CDP) : await chromium.launch();
    await work(browser, `http://127.0.0.1:${server.address().port}`, mode => { tileMode = mode; }, () => serverRequests);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
}

const region = page => page.getByRole('region', { name: 'Packet observations map' });
const width = bounds => (360 + bounds[2] - bounds[0]) % 360 || 360;

async function view(page) {
  return page.evaluate(() => window.engine.bounds());
}

async function zoomed(page, west, east) {
  await page.waitForFunction(([west, east]) => {
    const [currentWest, , currentEast] = window.engine.bounds();
    return currentEast - currentWest < east - west;
  }, [west, east]);
}

const observations = [
  { packet_id: 1, receiver: 'one', role: 'station', message_type: 'CAM', station_type: 5, latitude: 50.0755, longitude: 14.4378, heading: 120, marker_key: 'station-1' },
  { packet_id: 2, receiver: 'two', role: 'intersection', message_type: 'MAPEM', latitude: 50.0755, longitude: 14.4378, marker_key: 'intersection-1' },
].map(point => ({ ...point, received_us: Date.now() * 1000 }));

test('map keeps its viewport and stable marker focus through keyboard, overlap selection, zoom, and remount', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${url}/?user=one`);
    const map = region(page);
    await map.waitFor();
    await page.evaluate(points => engine.update(points, false, false), observations);
    const cluster = page.getByRole('button', { name: '2 positions' });
    await cluster.focus();
    await page.evaluate(points => engine.update(points.map(point => ({ ...point, packet_id: point.packet_id + 4 })), false, false), observations);
    assert.equal(await cluster.evaluate(node => node.getRootNode().activeElement === node), true);
    await cluster.press('Enter');
    assert.deepEqual(await page.evaluate(() => stats.choices), [[5, 6]]);

    const bounds = await view(page);
    await map.focus();
    await map.press('ArrowRight');
    assert.ok((await view(page))[0] > bounds[0]);
    await map.press('+');
    const keyboard = await view(page);
    assert.ok(width(keyboard) < width(bounds));
    await page.mouse.move(640, 210);
    await page.mouse.wheel(0, -180);
    await zoomed(page, keyboard[0], keyboard[2]);
    const wheel = await view(page);
    const anchorFraction = 640 / 900;
    const anchorBefore = keyboard[0] + width(keyboard) * anchorFraction;
    const anchorAfter = wheel[0] + width(wheel) * anchorFraction;
    assert.ok(Math.abs(anchorAfter - anchorBefore) < 0.0002);
    await page.mouse.dblclick(358, 180);
    const doubleClick = await view(page);
    assert.ok(width(doubleClick) < width(wheel));

    await page.evaluate(() => { engine.unmount(); engine.mount(); engine.mount(); });
    assert.equal(await map.count(), 1);
    assert.deepEqual(await view(page), doubleClick);
    await page.reload();
    await map.waitFor();
    for (const [index, actual] of (await view(page)).entries()) assert.ok(Math.abs(actual - doubleClick[index]) < 0.00003);
    await page.goto(`${url}/?user=two`);
    await map.waitFor();
    assert.equal(width(await view(page)), width(bounds));
    await page.goto(`${url}/?user=one`);
    await map.waitFor();
    await page.getByRole('button', { name: 'Reset map view' }).click();
    assert.equal(width(await view(page)), width(bounds));
    const beforeResize = await view(page);
    await page.evaluate(() => { engine.root.style.height = '360px'; });
    await page.waitForFunction(([south, north]) => {
      const current = window.engine.bounds();
      return current[3] - current[1] < north - south;
    }, [beforeResize[1], beforeResize[3]]);
    const resized = await view(page);
    assert.equal(width(resized), width(beforeResize));
    assert.ok(Math.abs((resized[1] + resized[3]) / 2 - (beforeResize[1] + beforeResize[3]) / 2) < 0.0001);
    await page.reload();
    await map.waitFor();
    assert.equal(width(await view(page)), width(bounds));
    assert.deepEqual(errors, []);
    await page.close();
  });
});

test('tile retries, disposal and provider switches preserve a credential-free grid and custom source', async () => {
  await runBrowser(async (browser, url, tileMode, serverRequests) => {
    const page = await browser.newPage();
    await page.goto(url);
    await page.getByText('Coordinate grid').waitFor();
    assert.equal(serverRequests(), 0);
    await page.evaluate(() => engine.configure({}));
    await page.getByText('Some map tiles could not be loaded.').waitFor();
    assert.ok(serverRequests() > 0);
    tileMode('success');
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.waitForFunction(() => stats.created.length > 0);
    await page.getByRole('link', { name: '© OpenStreetMap contributors' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Retry' }).isVisible(), false);
    tileMode('hold');
    const old = serverRequests();
    const pending = page.waitForRequest(request => request.url().includes('/api/map_tiles/raster/13/'));
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await pending;
    await page.evaluate(() => engine.configure({ use_default_tiles: false }));
    await page.waitForFunction(() => stats.aborts.some(path => path.includes('/13/')) &&
      stats.created.every(url => stats.revoked.includes(url)));
    const cleared = serverRequests();
    assert.ok(cleared >= old);
    await page.getByRole('button', { name: 'Zoom out' }).click();
    assert.equal(serverRequests(), cleared);
    await page.route('https://custom.example/**', route => route.fulfill({ contentType: 'image/png', body: png }));
    const customRequest = page.waitForRequest('https://custom.example/**');
    await page.evaluate(() => engine.configure({ tile_url: 'https://custom.example/{z}/{x}/{y}.png', tile_attribution: 'Fixture tiles' }));
    assert.equal((await customRequest).headers().authorization, undefined);
    await page.getByText('Fixture tiles').waitFor();
    assert.equal(serverRequests(), cleared);
    await page.close();
  });
});

test('map supports touch pinch and fits the short extent across the antimeridian', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    await page.goto(url);
    await region(page).waitFor();
    const original = await view(page);
    const session = await page.context().newCDPSession(page);
    const finger = (id, x) => ({ id, x, y: 180 });
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [finger(1, 150), finger(2, 220)] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [finger(1, 104), finger(2, 266)] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await zoomed(page, original[0], original[2]);
    await page.evaluate(() => engine.fitExtent({ west: 179.4, south: 5, east: -179.9, north: 5.2 }));
    const antimeridian = await view(page);
    assert.ok(antimeridian[0] > 170 && antimeridian[2] < -170 && width(antimeridian) < 10);
    await page.close();
  });
});

test('a late device position cannot undo a drag and reset does not request permission', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.addInitScript(() => {
      navigator.permissions.query = async () => ({ state: 'prompt' });
      window.locationRequests = 0;
      navigator.geolocation.getCurrentPosition = success => {
        window.locationRequests++;
        window.finishLocation = () => success({ coords: { latitude: 48.21, longitude: 16.37, accuracy: 10 } });
      };
    });
    await page.goto(url);
    await region(page).waitFor();
    const initial = await view(page);
    await page.getByRole('button', { name: 'My location' }).click();
    await page.waitForFunction(() => window.locationRequests === 1);
    await page.mouse.move(370, 220);
    await page.mouse.down();
    await page.mouse.move(580, 280, { steps: 8 });
    const moved = page.waitForFunction(west => window.stats.viewports.at(-1)?.[0] !== west, initial[0]);
    await page.mouse.up();
    await moved;
    await page.evaluate(() => window.finishLocation());
    await page.waitForFunction(() => !document.querySelector('#fixture').shadowRoot.querySelector('[aria-label="My location"]').disabled);
    assert.ok((await view(page))[2] < 15);
    await page.getByRole('button', { name: 'Reset map view' }).click();
    await page.waitForFunction(west => Math.abs(window.engine.bounds()[0] - west) < 0.00003, initial[0]);
    assert.equal(await page.evaluate(() => window.locationRequests), 1);
    await page.close();
  });
});

test('CAM trails wrap beside their marker without changing fit or intercepting clicks', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.goto(url);
    await region(page).waitFor();
    await page.evaluate(() => {
      engine.fitExtent([179.998, 0, -179.998, 0]);
    });
    const before = await view(page);
    const point = { ...observations[0], latitude: 0, longitude: -179.999 };
    const trails = [{ receiver: 'one', station_id: 7, segments: [[[0, 179.999], [0, -179.999]]] }];
    await page.evaluate(({ point, trails }) => engine.update([point], false, false, undefined, false, trails), { point, trails });
    const path = page.locator('.leaflet-overlay-pane .cam-trail');
    await path.waitFor({ state: 'attached' });
    assert.deepEqual(await view(page), before);
    assert.ok(await path.evaluate(node => node.getTotalLength() > 5 && node.getTotalLength() < 200));
    assert.equal(await path.evaluate(node => getComputedStyle(node).pointerEvents), 'none');
    await page.getByRole('button', { name: /Reported station position.*Passenger car/ }).click();
    assert.deepEqual(await page.evaluate(() => stats.choices), [[1]]);
    await page.evaluate(() => {
      engine.mapView.setView([0, engine.mapView.getCenter().lng - 360], engine.mapView.getZoom());
    });
    assert.ok(await path.evaluate(node => node.getTotalLength() > 5 && node.getTotalLength() < 200));
    await page.evaluate(() => engine.clearTrails());
    await path.waitFor({ state: 'detached' });
    await page.evaluate(trails => {
      engine.update([], false, false, undefined, false, trails);
      engine.unmount();
      engine.mount();
    }, trails);
    assert.equal(await path.count(), 0);
  });
});

test('co-located MAPEM and SPATEM keep an exact anchor and stable focus as composition changes', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true, colorScheme: 'dark' });
    await page.goto(url);
    const points = observations.map((point, index) => ({ ...point, role: 'intersection', intersection_id: 42, region: 0,
      message_type: index ? 'SPATEM' : 'MAPEM', derived: Boolean(index) }));
    const push = (points, options = {}) => page.evaluate(([points, options]) =>
      engine.update(points, options.clustered ?? false, options.truncated ?? false), [points, options]);
    await push(points);
    const marker = page.locator('.g5-marker');
    await marker.focus();
    await marker.press('Space');
    assert.deepEqual(await page.evaluate(() => stats.choices), [[1, 2]]);
    assert.equal(await marker.getAttribute('aria-label'), 'Intersection 42 · MAPEM layout and SPATEM signals · 2 positions');
    const point = await marker.locator('..').evaluate(node => node.style.transform);
    await push([points[1]]);
    assert.equal(await marker.getAttribute('data-kind'), 'spatem');
    assert.equal(await marker.evaluate(node => node.getRootNode().activeElement === node), true);
    assert.equal(await marker.locator('..').evaluate(node => node.style.transform), point);
    await push([points[0], { ...points[1], message_type: 'CAM' }]);
    assert.equal(await marker.getAttribute('aria-label'), '2 positions');
    await push([{ ...points[0], intersection_id: 43 }, points[1]], { clustered: true, truncated: true });
    assert.match(await marker.getAttribute('aria-label'), /^Overlapping reports · MAPEM layout and SPATEM signals/);
    assert.deepEqual(await marker.locator('svg').evaluateAll(nodes => nodes.map(node => node.dataset.glyph)), ['mapem', 'spatem']);
    assert.equal(await marker.locator('.marker-count').textContent(), '2+');
    await page.close();
  });
});

test('overlapping CAM and DENM markers show both glyphs and keep the DENM anchor', async () => {
  await runBrowser(async (browser, url) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.goto(url);
    const [base] = observations;
    const event = { ...base, packet_id: 2, message_type: 'DENM', role: 'event', marker_key: 'hazard' };
    const vehicle = { ...base, station_type: 10, latitude: base.latitude + 0.00008 };
    const push = (points, clustered = false) => page.evaluate(([points, clustered]) =>
      engine.update(points, clustered, false), [points, clustered]);
    await page.evaluate(({ latitude, longitude }) => engine.mapView.setView([latitude, longitude], 17), event);
    await push([event]);
    const warning = page.locator('.g5-marker[data-kind=event]');
    await warning.waitFor();
    const anchor = await warning.locator('..').evaluate(node => node.style.transform);
    await warning.focus();
    await push([vehicle, event]);
    const pair = page.getByRole('button', { name: 'Vehicle and road event · 2 positions' });
    assert.deepEqual(await pair.locator('svg').evaluateAll(nodes => nodes.map(node => [node.dataset.glyph, node.dataset.trafficColor])),
      [['special-vehicle', 'cam'], ['event', 'denm']]);
    assert.equal(await pair.locator('..').evaluate(node => node.style.transform), anchor);
    assert.ok(await pair.evaluate(node => node.getRootNode().activeElement === node));
    await pair.press('Space');
    assert.deepEqual(await page.evaluate(() => stats.choices[0].sort()), [1, 2]);
    await push([vehicle, event], true);
    await page.getByRole('button', { name: /Vehicle and road event · 2 observations/ }).waitFor();
    await push([{ ...vehicle, latitude: base.latitude + 0.0005 }, event]);
    assert.equal(await page.locator('.g5-marker[data-kind=paired]').count(), 0);
    assert.equal(await page.locator('.g5-marker[data-kind=event]').count(), 1);
    assert.equal(await page.locator('.g5-marker[data-kind=special-vehicle]').count(), 1);
    await page.close();
  });
});
