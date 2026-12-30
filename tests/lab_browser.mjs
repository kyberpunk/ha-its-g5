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
const session = JSON.parse(execFileSync("docker", [
  "compose", "-p", "its-g5-lab", "-f", "compose.lab.yaml",
  "exec", "-T", "ha", "cat", "/config/.its_g5_lab_session.json",
], { cwd: root, encoding: "utf8" }));

const output = process.env.ITS_G5_SCREENSHOTS ?? new URL("../frontend/test-results/lab/", import.meta.url);
await mkdir(output, { recursive: true });
const out = (name) => typeof output === "string" ? `${output}/${name}` : new URL(name, output).pathname;
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ["--no-sandbox"],
});

try {
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const page = await desktop.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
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
  await panel.getByRole("combobox", { name: /Received/ }).selectOption("lastWeek");
  await panel.getByRole("button", { name: "Apply filters", exact: true }).click();
  await panel.locator(".marker").first().waitFor();
  await page.screenshot({ path: out("desktop-map.png") });

  await panel.locator(".marker").first().click();
  await panel.locator(".pick-row").first().waitFor();
  await panel.getByRole("navigation").getByRole("button", { name: "Messages", exact: true }).click();
  await panel.locator(".packet-type").filter({ hasText: "CAM" }).first().waitFor();
  await panel.getByText("Stations", { exact: true }).first().click();
  await panel.getByText("Settings", { exact: true }).first().click();

  const mobile = await browser.newContext({
    viewport: { width: 412, height: 915 },
    isMobile: true,
    hasTouch: true,
    acceptDownloads: true,
    storageState: await desktop.storageState(),
  });
  const phone = await mobile.newPage();
  const packetStarted = performance.now();
  await phone.goto(`${origin}/its-g5/packet/${session.restart_sample.id}`);
  const phonePanel = phone.locator("its-g5-panel");
  await phonePanel.locator(".tags").getByText(/signed.*unverified/i).waitFor({ timeout: 30000 });
  const packetReadyMs = Math.round(performance.now() - packetStarted);
  await phone.screenshot({ path: out("mobile-packet.png") });
  const downloadPromise = phone.waitForEvent("download");
  await phonePanel.getByRole("button", { name: "Original bytes", exact: true }).click();
  const download = await downloadPromise;
  assert.equal((await readFile(await download.path())).toString("hex"), session.restart_sample.raw_hex);
  assert.deepEqual(pageErrors, []);
  console.log("The panel loaded in Home Assistant. Map, Messages, Stations, Settings and the mobile packet deep link were exercised.");
  console.log(JSON.stringify({ mapReadyAfterLoginMs: mapReadyMs, mobilePacketReadyMs: packetReadyMs }));
} finally {
  await browser.close();
}
