/** Browser checks against the isolated HA container. Run the Docker smoke first. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { chromium } = require("playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const origin = `http://127.0.0.1:${process.env.ITS_G5_HA_PORT ?? "18123"}`;
const compose = ["compose", "-p", "its-g5-lab", "-f", "compose.lab.yaml", "exec", "-T", "ha"];
const lab = (...args) => execFileSync("docker", [...compose, ...args], { cwd: root, encoding: "utf8" });
const session = JSON.parse(lab("cat", "/config/.its_g5_lab_session.json"));

const output = process.env.ITS_G5_SCREENSHOTS ?? new URL("../frontend/test-results/lab/", import.meta.url);
await mkdir(output, { recursive: true });
const out = (name) => typeof output === "string" ? `${output}/${name}` : new URL(name, output).pathname;
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ["--no-sandbox"],
});

const nativeDashboards = [];
let seeded = false;
let ownerPage;
const ws = (page, message) => page.evaluate(request => document.querySelector("home-assistant").hass.callWS(request), message);

function monitorSocketErrors(page, errors) {
  const messages = payload => typeof payload === "string" && /^[{[]/.test(payload)
    ? [JSON.parse(payload)].flat() : [];
  page.on("websocket", socket => {
    const pending = new Map();
    socket.on("framesent", ({ payload }) => {
      for (const request of messages(payload)) {
        if (request.id && request.type) pending.set(request.id, request.type);
      }
    });
    socket.on("framereceived", ({ payload }) => {
      for (const reply of messages(payload)) {
        if (reply.type !== "result") continue;
        if (reply.error) errors.push(`${pending.get(reply.id)} (${reply.error.code})`);
        pending.delete(reply.id);
      }
    });
  });
}

async function monitorRejections(context) {
  await context.addInitScript(() => {
    window.addEventListener("unhandledrejection", event => {
      if (event.reason && typeof event.reason === "object" && !(event.reason instanceof Error)) {
        console.error("[HA rejection]", JSON.stringify({ code: event.reason.code, message: event.reason.message }));
      }
    });
  });
}

async function waitForStreetTiles(panel) {
  const tiles = panel.locator(".map-tiles img.leaflet-tile");
  await tiles.first().waitFor({ state: "attached" });
  await panel.evaluate(async element => {
    const deadline = performance.now() + 18000;
    do {
      const tiles = [...element.shadowRoot.querySelectorAll(".map-tiles img.leaflet-tile")];
      if (tiles.length && tiles.every(tile => tile.complete && tile.naturalWidth > 0)) return;
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (performance.now() < deadline);
    throw Error("The visible Home Assistant street tiles did not finish loading.");
  });
}

async function showNativeMap(page, url, expected) {
  await page.goto(`${origin}/${url}`);
  const map = page.locator("hui-map-card ha-map");
  await map.waitFor({ timeout: 30_000 });
  await map.locator(".maplibregl-canvas, .leaflet-tile-loaded").first().waitFor({ timeout: 30_000 });
  await map.locator("ha-entity-marker, .cluster-marker").first().waitFor({ timeout: 30_000 });
  const actual = await map.evaluate(element => element.entities.map(entry => typeof entry === "string" ? entry : entry.entity_id));
  assert(expected.every(entity => actual.includes(entity)), `${url}: ${JSON.stringify(actual)}`);
}

async function addMapDashboard(page, title, url, config) {
  const dashboard = await ws(page, {
    type: "lovelace/dashboards/create", title, url_path: url, show_in_sidebar: false, require_admin: true,
  });
  nativeDashboards.push(dashboard.id);
  await ws(page, { type: "lovelace/config/save", url_path: url, config });
}

try {
  seeded = true;
  const { receiver_suffix: fixtureSuffix } = JSON.parse(
    lab("python", "/lab/tests/lab_smoke.py", "--native-browser").trim().split("\n").at(-1),
  );
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: "dark", acceptDownloads: true });
  await monitorRejections(desktop);
  const page = ownerPage = await desktop.newPage();
  const pageErrors = [];
  const socketErrors = [];
  monitorSocketErrors(page, socketErrors);
  page.on("pageerror", error => pageErrors.push(`${new URL(page.url()).pathname}: ${error.stack || error.message}`));
  page.on("console", message => {
    if (message.text().startsWith("[HA rejection]")) pageErrors.push(message.text());
  });
  await page.goto(`${origin}/its-g5`);
  await page.locator("input[name=username]").fill("lab-owner");
  await page.locator("input[name=password]").fill(session.owner_password);
  const loginStarted = performance.now();
  await page.getByRole("button", { name: /log in/i }).click();
  const panel = page.locator("its-g5-panel");
  await panel.waitFor({ timeout: 30000 });
  await panel.getByText("Messages", { exact: true }).first().waitFor();
  await panel.getByLabel("Packet observations map", { exact: true }).waitFor();
  const mapReadyMs = Math.round(performance.now() - loginStarted);
  const filters = panel.getByRole("button", { name: /^Filters(?: \(\d+\))?$/ });
  const filter = panel.getByRole("dialog", { name: "Filters" });
  await filters.click();
  await filter.getByLabel("Search", { exact: true }).fill(fixtureSuffix);
  await filter.getByRole("button", { name: "Apply filters", exact: true }).click();
  await panel.getByRole("button", { name: "Fit points", exact: true }).click();
  await panel.locator(".g5-marker").first().waitFor();
  await waitForStreetTiles(panel);
  await page.screenshot({ path: out("desktop-map.png") });
  const pair = panel.getByRole("button", { name: /MAPEM layout and SPATEM signals/ });
  assert.deepEqual(await pair.locator("svg").evaluateAll(nodes => nodes.map(node => node.dataset.glyph)), ["mapem", "spatem"]);
  await pair.click();
  const mapemReport = panel.locator(".pick article").filter({ hasText: "MAPEM" }).filter({ hasNotText: "SPATEM" });
  await mapemReport.getByRole("button", { name: "Explore intersection" }).click();
  const junction = panel.getByRole("dialog", { name: "Intersection Explorer" });
  await junction.getByText("2 of 2 lane paths available", { exact: false }).waitFor();
  await junction.getByRole("button", { name: "Connection diagram" }).click();
  await junction.getByRole("combobox", { name: "Signal group" }).selectOption("1");
  await junction.getByRole("button", { name: "Go live" }).click();
  await junction.getByText(/^Live ·/).waitFor();
  await page.keyboard.press("Escape");
  await junction.waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");

  const navigation = panel.getByRole("navigation");
  await filters.click();
  await filter.getByRole("combobox", { name: /^Message type/ }).selectOption("SPATEM");
  await filter.getByRole("button", { name: "Apply filters", exact: true }).click();
  await panel.getByRole("button", { name: "Fit points", exact: true }).click();
  await panel.locator(".g5-marker[data-kind=spatem].is-derived").first().click();
  await panel.locator(".pick").getByRole("button", { name: "Source MAPEM" }).waitFor();
  await panel.locator(".pick").getByRole("button", { name: "Inspect packet" }).click();
  const inspector = panel.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Close packet inspector" }) });
  await inspector.getByText("SPATEM", { exact: true }).first().waitFor();
  await inspector.getByRole("link", { name: "Source MAPEM" }).click();
  await inspector.getByText("MAPEM", { exact: true }).first().waitFor();
  await panel.getByRole("button", { name: "Close packet inspector" }).click();
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await panel.locator(".packet-type").filter({ hasText: "SPATEM" }).first().waitFor();
  await navigation.getByRole("button", { name: "Map", exact: true }).click();
  await panel.getByRole("button", { name: "Expand packet drawer" }).click();
  assert.equal(await panel.locator(".packet-drawer").getAttribute("data-size"), "expanded");
  await page.keyboard.press("Escape");
  assert.equal(await panel.locator(".packet-drawer").getAttribute("data-size"), "preview");
  await navigation.getByRole("button", { name: "Stations", exact: true }).click();
  await navigation.getByRole("button", { name: "Settings", exact: true }).click();
  await panel.getByText("Home Assistant Map", { exact: true }).waitFor();

  const [ivi, iviCancellation] = session.restart_ivim;
  await navigation.getByRole("button", { name: "Map", exact: true }).click();
  await filters.click();
  await filter.getByLabel("Search", { exact: true }).fill("");
  await filter.getByRole("combobox", { name: "Receiver", exact: true }).selectOption(ivi.receiver);
  await filter.getByRole("combobox", { name: "Message type", exact: true }).selectOption("IVIM");
  await filter.getByRole("button", { name: "Apply filters", exact: true }).click();
  await panel.locator(".packet-drawer").getByText("Latest report · Cancellation · IVI 42", { exact: true }).waitFor();
  await panel.getByLabel("Map mode").selectOption("observations");
  await panel.getByRole("button", { name: "Fit points", exact: true }).click();
  await panel.getByRole("button", { name: /IVIM reference point · Speed limit 80 km\/h · Lane 2/ }).click();
  await panel.locator(".pick").getByRole("button", { name: "Inspect packet" }).click();
  await inspector.getByRole("heading", { name: "Road signs and information" }).waitFor();
  await inspector.getByText("Práce na silnici", { exact: true }).waitFor();
  const iviDownload = page.waitForEvent("download");
  await inspector.getByRole("button", { name: "Original bytes", exact: true }).click();
  assert.equal((await readFile(await (await iviDownload).path())).toString("hex"), ivi.raw_hex);
  await inspector.getByRole("button", { name: "Close packet inspector" }).click();
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await panel.getByRole("button", { name: "Individual", exact: true }).click();
  await panel.getByRole("button", { name: `Inspect packet ${iviCancellation.id}`, exact: true }).click();
  await inspector.getByText("Cancellation · IVI 42", { exact: true }).waitFor();
  assert.equal(await inspector.getByRole("heading", { name: "Coordinates" }).count(), 0);
  await inspector.getByRole("button", { name: "Close packet inspector" }).click();

  const shared = (await ws(page, { type: "get_states" }))
    .filter(entity => entity.attributes.source === "its_g5").map(entity => entity.entity_id);
  assert.equal(shared.length, 4);
  const dashboards = await ws(page, { type: "lovelace/dashboards/list" });
  const defaultMap = dashboards.some(dashboard => dashboard.url_path === "map") ? "map" : "its-g5-lab-map";
  if (defaultMap !== "map") {
    await addMapDashboard(page, "Map", defaultMap, { strategy: { type: "map" } });
  }
  await showNativeMap(page, defaultMap, shared);
  const sourceCard = "its-g5-lab-source";
  await addMapDashboard(page, "ITS-G5 locations", sourceCard, {
    views: [{ title: "ITS-G5 locations", cards: [{ type: "map", geo_location_sources: ["its_g5"] }] }],
  });
  await showNativeMap(page, sourceCard, shared);
  const iconCard = "its-g5-lab-icons";
  await addMapDashboard(page, "ITS-G5 locations", iconCard, {
    views: [{ title: "ITS-G5 locations", type: "panel", cards: [{
      type: "map", cluster: false, geo_location_sources: [{ source: "its_g5", label_mode: "icon" }],
    }] }],
  });
  await showNativeMap(page, iconCard, shared);
  const nativeMap = page.locator("hui-map-card ha-map");
  const nativeIcons = nativeMap.locator("ha-entity-marker ha-state-icon");
  await nativeIcons.first().waitFor();
  await nativeIcons.first().locator("ha-svg-icon svg path").waitFor({ state: "attached" });
  const glyphs = await nativeIcons.evaluateAll(nodes => nodes.map(node => {
    const findPath = root => {
      if (!root) return undefined;
      const path = root.querySelector("svg path");
      if (path) return path.getAttribute("d");
      for (const child of root.querySelectorAll("*")) {
        const nested = findPath(child.shadowRoot);
        if (nested) return nested;
      }
    };
    return [node.stateObj?.attributes.icon, findPath(node.shadowRoot)];
  }));
  const expectedGlyphs = new Map(glyphs.filter(([icon, path]) => icon && path));
  for (const icon of ["mdi:radio-tower", "mdi:directions-fork", "mdi:excavator"]) assert(expectedGlyphs.has(icon), icon);
  assert.equal(new Set(expectedGlyphs.values()).size, 3);
  await page.waitForFunction(() => document.querySelector("home-assistant")?.hass.themes.darkMode);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: out("native-map.png") });

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
    acceptDownloads: true,
    storageState: await desktop.storageState(),
  });
  await monitorRejections(mobile);
  const phone = await mobile.newPage();
  monitorSocketErrors(phone, socketErrors);
  phone.on("pageerror", error => pageErrors.push(`${new URL(phone.url()).pathname}: ${error.stack || error.message}`));
  phone.on("console", message => {
    if (message.text().startsWith("[HA rejection]")) pageErrors.push(message.text());
  });
  await phone.goto(`${origin}/its-g5`);
  const phonePanel = phone.locator("its-g5-panel");
  await phonePanel.getByRole("button", { name: "Filters", exact: true }).click();
  const phoneFilters = phonePanel.getByRole("dialog", { name: "Filters" });
  await phoneFilters.getByLabel("Search", { exact: true }).fill(fixtureSuffix);
  await phoneFilters.getByRole("button", { name: "Apply filters", exact: true }).click();
  await phonePanel.getByRole("button", { name: "Fit points", exact: true }).click();
  await phonePanel.locator(".g5-marker").first().waitFor();
  await waitForStreetTiles(phonePanel);
  await phone.screenshot({ path: out("mobile-map.png") });
  const packetStarted = performance.now();
  await phone.goto(`${origin}/its-g5/packet/${session.restart_sample.id}`);
  await phonePanel.locator(".tags").getByText(/signed.*unverified/i).waitFor({ timeout: 30000 });
  const packetReadyMs = Math.round(performance.now() - packetStarted);
  await phone.screenshot({ path: out("mobile-packet.png") });
  const downloadPromise = phone.waitForEvent("download");
  await phonePanel.getByRole("button", { name: "Original bytes", exact: true }).click();
  const download = await downloadPromise;
  assert.equal((await readFile(await download.path())).toString("hex"), session.restart_sample.raw_hex);
  const recorded = session.restart_spatem;
  await phone.goto(`${origin}/its-g5/packet/${recorded.id}`);
  const signalPacket = phonePanel.getByRole("dialog", { name: `Packet ${recorded.id}` });
  await signalPacket.getByText("Change likely in 12 s", { exact: true }).waitFor();
  await signalPacket.getByRole("button", { name: "Explore group on layout", exact: true }).click();
  const recording = phonePanel.getByRole("dialog", { name: "Intersection Explorer" });
  const prediction = recording.locator(".signal-predictions");
  await prediction.getByText("Change likely in 12 s", { exact: true }).waitFor();
  await recording.getByRole("button", { name: "Next report", exact: true }).click();
  await prediction.getByText(`Packet #${recorded.revised}`, { exact: false }).waitFor();
  await prediction.getByText("Change likely in 11 s", { exact: true }).waitFor();
  await recording.getByRole("button", { name: "Next report", exact: true }).click();
  await prediction.getByText(`Packet #${recorded.missing}`, { exact: false }).waitFor();
  await prediction.getByText("No timing sent", { exact: true }).waitFor();
  await recording.getByRole("button", { name: "Original report", exact: true }).click();
  await prediction.getByText("Change likely in 12 s", { exact: true }).waitFor();
  await phone.screenshot({ path: out("recorded-predictions.png") });
  assert.deepEqual(pageErrors, [], socketErrors.join(", "));
  console.log("Intersection Explorer, recorded SPATEM predictions, refreshed IVIM captures, native maps, and mobile byte downloads passed.");
  console.log(JSON.stringify({ mapReadyAfterLoginMs: mapReadyMs, mobilePacketReadyMs: packetReadyMs }));
} catch (error) {
  if (ownerPage) await ownerPage.screenshot({ path: out("browser-failure.png") }).catch(() => undefined);
  throw error;
} finally {
  try {
    for (const id of nativeDashboards) await ws(ownerPage, { type: "lovelace/dashboards/delete", dashboard_id: id });
  } finally {
    await browser.close();
    if (seeded) lab("python", "/lab/tests/lab_smoke.py", "--setup-only");
  }
}
