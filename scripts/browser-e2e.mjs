import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { decryptJSON, loadOrCreateKey } from "../server/crypto.mjs";

const BROWSERS = [
  process.env.BROWSER_PATH,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/microsoft-edge",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);
const executablePath = BROWSERS.find((candidate) => fs.existsSync(candidate));
if (!executablePath) {
  console.log("SKIP: no Chromium-based browser found. Set BROWSER_PATH to one and retry.");
  process.exit(0);
}

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const ROOM = `e2e${Date.now().toString(36)}`;
const ROOM_FILE = path.join(process.cwd(), "data", "rooms", `${ROOM}.json`);

try {
  const health = await fetch(`${BASE}/api/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch {
  console.error(`Server is not running at ${BASE}. Start it with "npm start" first.`);
  process.exit(1);
}

const HASH = `(() => {
  const canvases = [...document.querySelectorAll("canvas.excalidraw__canvas")];
  let h = 2166136261;
  for (const c of canvases) {
    const ctx = c.getContext("2d");
    if (!ctx || !c.width || !c.height) continue;
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    for (let i = 0; i < data.length; i += 41) { h ^= data[i]; h = Math.imul(h, 16777619); }
  }
  return h >>> 0;
})()`;

const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const pageA = await context.newPage();
const pageB = await context.newPage();
const errors = [];

for (const [name, page] of [
  ["A", pageA],
  ["B", pageB],
]) {
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`${name}: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`${name}: ${error.message}`));
}

// All app controls live in Excalidraw's hamburger menu now.
const openMenu = async (page) => {
  await page.click('[data-testid="main-menu-trigger"]');
  await page.waitForSelector(".menu-sync-view");
};

const closeMenu = async (page) => {
  await page.click('[data-testid="main-menu-trigger"]');
  await page.waitForFunction(() => !document.querySelector(".menu-sync-view"));
};

let failed = false;
try {
  await pageA.goto(`${BASE}/?room=${ROOM}`, { waitUntil: "networkidle" });
  await pageB.goto(`${BASE}/?room=${ROOM}`, { waitUntil: "networkidle" });
  await pageA.waitForSelector("canvas.excalidraw__canvas.static");
  await pageB.waitForSelector("canvas.excalidraw__canvas.static");
  assert.equal(await pageA.locator(".toolbar").count(), 0, "there should be no custom navbar");
  await pageA.waitForTimeout(500);

  const before = await pageB.evaluate(HASH);

  await pageA.click('[data-testid="toolbar-rectangle"]', { force: true });
  const box = await pageA.locator("canvas.excalidraw__canvas.interactive").boundingBox();
  assert.ok(box, "canvas should have a bounding box");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await pageA.mouse.move(cx - 160, cy - 110);
  await pageA.mouse.down();
  await pageA.mouse.move(cx + 160, cy + 110, { steps: 12 });
  await pageA.mouse.up();

  await pageB.waitForFunction(
    `(() => { const h = ${HASH}; return h !== ${before}; })()`,
    null,
    { timeout: 10000 },
  );

  await pageA.waitForTimeout(800);
  for (let i = 0; i < 50 && !fs.existsSync(ROOM_FILE); i++) await pageA.waitForTimeout(100);
  assert.ok(fs.existsSync(ROOM_FILE), "room should be persisted to disk");
  const encryptionKey = loadOrCreateKey(path.join(process.cwd(), "data", "server.key"));
  const saved = decryptJSON(JSON.parse(fs.readFileSync(ROOM_FILE, "utf8")), encryptionKey);
  assert.ok(saved?.elements?.length >= 1, "persisted scene should contain the rectangle");

  // Right-click must not open the context menu; right-drag pans the canvas
  // (and the pan view-syncs to the other device like wheel scrolling does).
  const panHashA = await pageA.evaluate(HASH);
  const panHashB = await pageB.evaluate(HASH);
  const panBox = await pageA.locator("canvas.excalidraw__canvas.interactive").boundingBox();
  const panCx = panBox.x + panBox.width / 2;
  const panCy = panBox.y + panBox.height / 2;
  // The transparent guard overlay must exist during the right press and
  // disappear right after, so it can never swallow later left clicks.
  await pageA.mouse.move(panCx, panCy);
  await pageA.mouse.down({ button: "right" });
  assert.equal(
    await pageA.evaluate(() => Boolean(document.querySelector("#__rightclick-overlay"))),
    true,
    "right-press overlay should be active",
  );
  await pageA.mouse.up({ button: "right" });
  await pageA.waitForTimeout(250);
  assert.equal(
    await pageA.evaluate(() => Boolean(document.querySelector("#__rightclick-overlay"))),
    false,
    "right-press overlay should be removed",
  );

  const blockedBefore = await pageA.evaluate(() => window.__rightClickBlocked || 0);
  for (const [offsetX, offsetY] of [
    [0, 0],
    [-220, -140],
    [260, 160],
  ]) {
    await pageA.mouse.move(panCx + offsetX, panCy + offsetY);
    await pageA.mouse.down({ button: "right" });
    await pageA.mouse.up({ button: "right" });
    await pageA.waitForTimeout(150);
  }
  const blockedAfter = await pageA.evaluate(() => window.__rightClickBlocked || 0);
  assert.ok(
    blockedAfter > blockedBefore,
    "the inline right-click guard should run (otherwise the browser native menu can appear)",
  );
  assert.equal(
    await pageA.locator(".context-menu").count(),
    0,
    "right-click should not open the context menu",
  );
  const rightClickPrevented = await pageA.evaluate(() => {
    const results = {};
    for (const [name, selector] of [
      ["canvas", "canvas.excalidraw__canvas.interactive"],
      ["editor", ".excalidraw"],
      ["wrapper", ".excalidraw__canvas-wrapper"],
    ]) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 });
      el.dispatchEvent(mouseDown);
      const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      el.dispatchEvent(contextMenu);
      results[name] = { mouseDown: mouseDown.defaultPrevented, contextMenu: contextMenu.defaultPrevented };
    }
    return results;
  });
  for (const name of ["canvas", "editor", "wrapper"]) {
    assert.deepEqual(
      rightClickPrevented[name],
      { mouseDown: true, contextMenu: true },
      `right-click on ${name} must be cancelled`,
    );
  }
  await pageA.mouse.down({ button: "right" });
  await pageA.mouse.move(panCx + 200, panCy + 130, { steps: 12 });
  await pageA.mouse.up({ button: "right" });
  await pageA.waitForFunction(
    `(() => { const h = ${HASH}; return h !== ${panHashA}; })()`,
    null,
    { timeout: 10000 },
  );
  const blockedAfterPan = await pageA.evaluate(() => window.__rightClickBlocked || 0);
  assert.ok(blockedAfterPan > blockedAfter, "right-drag should also be guarded");
  await pageB.waitForFunction(
    `(() => { const h = ${HASH}; return h !== ${panHashB}; })()`,
    null,
    { timeout: 10000 },
  );

  // Freehand stroke: append-only point deltas must reconstruct on B too.
  const strokeHashB = await pageB.evaluate(HASH);
  await pageA.click('[data-testid="toolbar-freedraw"]', { force: true });
  const strokeBox = await pageA.locator("canvas.excalidraw__canvas.interactive").boundingBox();
  const sx = strokeBox.x + strokeBox.width / 2;
  const sy = strokeBox.y + strokeBox.height / 2;
  await pageA.mouse.move(sx - 180, sy - 60);
  await pageA.mouse.down();
  await pageA.mouse.move(sx - 60, sy + 40, { steps: 10 });
  await pageA.mouse.move(sx + 80, sy - 50, { steps: 10 });
  await pageA.mouse.move(sx + 190, sy + 30, { steps: 10 });
  await pageA.mouse.up();
  await pageB.waitForFunction(
    `(() => { const h = ${HASH}; return h !== ${strokeHashB}; })()`,
    null,
    { timeout: 10000 },
  );

  // The local IndexedDB cache (instant reopen) should hold this scene.
  await pageA.waitForFunction(
    async (room) =>
      await new Promise((resolve) => {
        const request = indexedDB.open("ownboard-cache", 1);
        request.onupgradeneeded = () => resolve(false);
        request.onerror = () => resolve(false);
        request.onsuccess = () => {
          try {
            const get = request.result
              .transaction("scenes", "readonly")
              .objectStore("scenes")
              .get(room);
            get.onsuccess = () => resolve((get.result?.elements?.length || 0) >= 2);
            get.onerror = () => resolve(false);
          } catch {
            resolve(false);
          }
        };
      }),
    ROOM,
    { timeout: 10000 },
  );

  // Hover draw: gliding with NO button pressed draws (trackpad-as-tablet).
  const countFreedrawPoints = () => {
    const raw = JSON.parse(fs.readFileSync(ROOM_FILE, "utf8"));
    const savedRoom = decryptJSON(raw, encryptionKey);
    return (savedRoom?.elements || [])
      .filter((entry) => entry.type === "freedraw")
      .reduce((total, entry) => total + (entry.points?.length || 0), 0);
  };
  const beforeHoverPoints = countFreedrawPoints();
  await openMenu(pageA);
  await pageA.click(".menu-hover-draw");
  await pageA.waitForTimeout(400);
  const hoverHashB = await pageB.evaluate(HASH);
  await pageA.mouse.move(panCx - 220, panCy - 60);
  await pageA.mouse.move(panCx - 40, panCy + 50, { steps: 10 });
  await pageA.mouse.move(panCx + 180, panCy - 40, { steps: 10 });
  await pageB.waitForFunction(
    `(() => { const h = ${HASH}; return h !== ${hoverHashB}; })()`,
    null,
    { timeout: 10000 },
  );
  for (let i = 0; i < 20 && countFreedrawPoints() <= beforeHoverPoints + 2; i++) {
    await pageA.waitForTimeout(250);
  }
  assert.ok(
    countFreedrawPoints() > beforeHoverPoints + 2,
    "hover glide should create persisted freehand points",
  );

  // Toggling off stops hover drawing (baseline taken after the toggle).
  await openMenu(pageA);
  await pageA.click(".menu-hover-draw");
  await pageA.waitForTimeout(1500);
  const pointsAfterOff = countFreedrawPoints();
  await pageA.mouse.move(panCx - 200, panCy + 80);
  await pageA.mouse.move(panCx + 200, panCy - 80, { steps: 12 });
  await pageA.waitForTimeout(1500);
  assert.equal(
    countFreedrawPoints(),
    pointsAfterOff,
    "gliding with hover draw off should not add points",
  );

  // View sync is on by default: zooming on A must move B with no toggle.
  const beforeSync = await pageB.evaluate(HASH);
  await pageA.click('[aria-label="Zoom out"]');
  await pageB.waitForFunction(
    `(() => { const h = ${HASH}; return h !== ${beforeSync}; })()`,
    null,
    { timeout: 10000 },
  );

  // Turning it off (via the menu) must make B's view independent again.
  const beforeFree = await pageB.evaluate(HASH);
  await openMenu(pageB);
  await pageB.click(".menu-sync-view");
  await pageB.waitForTimeout(400);
  await pageA.click('[aria-label="Zoom out"]');
  await pageB.waitForTimeout(1200);
  assert.equal(await pageB.evaluate(HASH), beforeFree, "view should stay put when sync is off");

  // Turning it back on re-adopts the shared view.
  await openMenu(pageB);
  await pageB.click(".menu-sync-view");
  await pageB.waitForFunction(
    `(() => { const h = ${HASH}; return h !== ${beforeFree}; })()`,
    null,
    { timeout: 10000 },
  );

  // Full screen lives in the menu too (desktop: real browser fullscreen).
  // Browsers refuse fullscreen from a background tab, so activate A first.
  await pageA.bringToFront();
  await openMenu(pageA);
  assert.equal(await pageA.locator("#menu-room-input").isVisible(), true, "room control should be in the menu");
  assert.equal(await pageA.locator("#menu-name-input").isVisible(), true, "name control should be in the menu");
  assert.equal(await pageA.locator(".menu-share").isVisible(), true, "share control should be in the menu");
  await pageA.screenshot({ path: path.join(process.cwd(), "data", "e2e-menu.png") });
  await pageA.click(".menu-fullscreen");
  await pageA.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 5000 });
  await pageA.keyboard.press("Escape");
  await pageA.waitForTimeout(500);
  if (await pageA.evaluate(() => !!document.fullscreenElement)) {
    // Synthetic Escape doesn't leave fullscreen in headless Edge (real
    // browsers exit on Esc natively); leave via the API instead.
    await pageA.evaluate(() => document.exitFullscreen());
  }
  await pageA.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });

  // A newly opened device must adopt the room view, not yank the existing one.
  const zoomText = async (page) =>
    (await page.locator('[aria-label="Reset zoom"]').textContent()).trim();
  const sharedZoom = await zoomText(pageA);
  const pageC = await context.newPage();
  await pageC.goto(`${BASE}/?room=${ROOM}`, { waitUntil: "networkidle" });
  await pageC.waitForSelector("canvas.excalidraw__canvas.static");
  await pageC.waitForTimeout(1500);
  assert.equal(await zoomText(pageA), sharedZoom, "joiner must not move existing devices");
  assert.equal(await zoomText(pageC), sharedZoom, "joiner should adopt the shared zoom");
  await pageC.close();

  // Scenes & folders dashboard: create a folder, then a scene, land in it.
  await openMenu(pageA);
  await pageA.click(".menu-library");
  await pageA.waitForSelector("#library-new-scene");
  assert.equal(await pageA.locator(".library-panel").isVisible(), true, "dashboard should open from the menu");
  await pageA.fill("#library-new-folder", "UI Folder");
  await pageA.getByRole("button", { name: "Add folder" }).click();
  await pageA.waitForFunction(() => document.body.innerText.includes("UI Folder"), null, { timeout: 5000 });
  await pageA.fill("#library-new-scene", "UI Test Scene");
  await pageA.click("#library-create-scene");
  await pageA.waitForFunction(() => !document.querySelector(".library-panel"), null, { timeout: 5000 });
  await pageA.waitForFunction(
    (before) => {
      const room = new URLSearchParams(window.location.search).get("room");
      return room && room !== before;
    },
    ROOM,
    { timeout: 5000 },
  );
  const createdRoom = await pageA.evaluate(
    () => new URLSearchParams(window.location.search).get("room"),
  );
  assert.ok(createdRoom && createdRoom !== ROOM, "creating a scene should join it");

  await openMenu(pageA);
  await pageA.click(".menu-library");
  await pageA.waitForSelector("#library-new-scene");
  await pageA.waitForFunction(() => document.body.innerText.includes("UI Test Scene"), null, {
    timeout: 5000,
  });
  await pageA.click(".library-close");
  await pageA.waitForFunction(() => !document.querySelector(".library-panel"));

  const realErrors = errors.filter((line) => !line.includes("Permissions policy violation: unload"));
  assert.deepEqual(realErrors, [], "no browser console errors");

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });
  const pageM = await mobile.newPage();
  await pageM.goto(`${BASE}/?room=${ROOM}`, { waitUntil: "networkidle" });
  await pageM.waitForSelector("canvas.excalidraw__canvas.static");
  assert.equal(await pageM.locator(".toolbar").count(), 0, "phone should have no navbar either");

  const canvasBox = await pageM.locator(".canvas").boundingBox();
  assert.ok(canvasBox && canvasBox.height >= 800, "canvas should fill the whole phone screen");
  const wasPortrait = await pageM.evaluate(() => window.innerHeight >= window.innerWidth);

  // Controls live in the hamburger menu on the phone as well.
  await pageM.click('[data-testid="main-menu-trigger"]');
  await pageM.waitForSelector(".menu-sync-view");
  assert.equal(await pageM.locator("#menu-room-input").isVisible(), true, "room control should be in the phone menu");
  assert.equal(await pageM.locator(".menu-share").isVisible(), true, "share should be in the phone menu");
  assert.equal(await pageM.locator(".menu-fullscreen").isVisible(), true, "full screen should be in the phone menu");
  await pageM.screenshot({ path: path.join(process.cwd(), "data", "e2e-mobile-menu.png") });
  await pageM.click(".menu-library");
  await pageM.waitForSelector(".library-panel");
  await pageM.waitForTimeout(300);
  await pageM.screenshot({ path: path.join(process.cwd(), "data", "e2e-mobile-library.png") });
  await pageM.click(".library-close");
  await pageM.waitForFunction(() => !document.querySelector(".library-panel"));
  assert.equal(
    await pageM.evaluate(() => window.innerHeight >= window.innerWidth),
    wasPortrait,
    "opening the menu must not rotate the phone",
  );

  await pageA.screenshot({ path: path.join(process.cwd(), "data", "e2e-phone.png") });
  await pageB.screenshot({ path: path.join(process.cwd(), "data", "e2e-desktop.png") });
  await pageM.screenshot({ path: path.join(process.cwd(), "data", "e2e-mobile.png") });
  await mobile.close();

  console.log(
    `PASS: live scene sync (${saved.elements.length} element persisted), right-click guard + overlay + right-drag pan, hover draw (trackpad glide), default view sync, menu-based sync toggle, scenes & folders dashboard (desktop + phone), desktop fullscreen`,
  );
} catch (error) {
  failed = true;
  console.error("FAIL:", error.message);
  if (errors.length) console.error("console errors:", errors);
  await pageA.screenshot({ path: path.join(process.cwd(), "data", "e2e-fail-A.png") }).catch(() => {});
  await pageB.screenshot({ path: path.join(process.cwd(), "data", "e2e-fail-B.png") }).catch(() => {});
} finally {
  await browser.close();
  fs.rmSync(ROOM_FILE, { force: true });
}

process.exit(failed ? 1 : 0);
