import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decryptJSON, loadOrCreateKey } from "../server/crypto.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PORT = 3100 + Math.floor(Math.random() * 500);
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "excalidraw-tailnet-test-"));
const ROOM = `smoke${Date.now().toString(36)}`;

const server = spawn(process.execPath, [path.join(ROOT, "server", "index.mjs")], {
  env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DATA_DIR },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
server.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  throw new Error("server did not start");
}

function waitFor(ws, type, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error(`timed out waiting for "${type}"`));
    }, timeout);
    function onMessage(event) {
      let msg;
      try {
        msg = JSON.parse(event.data.toString());
      } catch {
        return;
      }
      if (msg.type === type) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(msg);
      }
    }
    ws.addEventListener("message", onMessage);
  });
}

const connect = async (user) => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.send(JSON.stringify({ type: "join", roomId: ROOM, user }));
  const init = await waitFor(ws, "init");
  assert.equal(init.roomId, ROOM);
  return { ws, init };
};

const element = {
  id: "smoke-rectangle",
  type: "rectangle",
  x: 10,
  y: 20,
  width: 100,
  height: 50,
  angle: 0,
  strokeColor: "#000000",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 1,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  groupIds: [],
  boundElements: null,
  locked: false,
  link: null,
  updated: 1,
  version: 1,
  versionNonce: 12345,
  isDeleted: false,
  seed: 1,
  roundness: null,
};

let failed = false;
try {
  await waitForServer();

  const a = await connect({ id: "phone", name: "Phone", color: { background: "#e03131", stroke: "#fff" } });
  const presenceOnA = waitFor(a.ws, "presence");
  const b = await connect({ id: "laptop", name: "Laptop", color: { background: "#1971c2", stroke: "#fff" } });

  assert.equal(a.init.elements.length, 0, "new room should start empty");
  const presence = await presenceOnA;
  assert.ok(presence.users.some((user) => user.id === "laptop"), "A should see B in presence");
  assert.ok(b.init.users.some((user) => user.id === "phone"), "B's init should list A");

  const smokeFile = {
    id: "img-smoke",
    mimeType: "image/png",
    created: 1,
    dataURL: "data:image/png;base64,AAAA",
  };
  const sceneOnB = waitFor(b.ws, "scene");
  const ackOnA = waitFor(a.ws, "ack");
  a.ws.send(JSON.stringify({ type: "scene", elements: [element], files: { "img-smoke": smokeFile } }));
  const scene = await sceneOnB;
  await ackOnA;
  assert.equal(scene.elements[0].id, element.id, "B should receive A's drawing");
  assert.equal(scene.from, "phone");
  assert.equal(scene.files["img-smoke"]?.id, "img-smoke", "B should receive A's image file");

  // Delta update: only the moved element is sent; the server must merge it
  // into the stored scene instead of replacing everything.
  const moved = { ...element, x: 999, version: 2, versionNonce: 999 };
  const deltaOnB = waitFor(b.ws, "scene");
  a.ws.send(JSON.stringify({ type: "scene", elements: [moved], files: {} }));
  const delta = await deltaOnB;
  assert.equal(delta.elements.length, 1, "delta should contain only the changed element");
  assert.equal(delta.elements[0].x, 999, "B should receive the moved element");

  // Freehand append delta: full stroke first, then only the new point.
  const stroke = {
    ...element,
    id: "stroke-1",
    type: "freedraw",
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    points: [
      [0, 0],
      [10, 10],
    ],
    pressures: [0.5, 0.5],
    simulatePressure: true,
    lastCommittedPoint: null,
    version: 1,
    versionNonce: 11,
  };
  const strokeOnB = waitFor(b.ws, "scene");
  a.ws.send(JSON.stringify({ type: "scene", elements: [stroke], files: {} }));
  await strokeOnB;

  const strokeAppend = {
    id: "stroke-1",
    startIndex: 2,
    points: [[20, 20]],
    pressures: [0.6],
    x: 0,
    y: 0,
    width: 20,
    height: 20,
    angle: 0,
    version: 2,
    versionNonce: 12,
    updated: 2,
  };
  const appendOnB = waitFor(b.ws, "scene");
  a.ws.send(
    JSON.stringify({ type: "scene", elements: [], files: {}, pointsAppends: [strokeAppend] }),
  );
  const appendMsg = await appendOnB;
  assert.equal(appendMsg.pointsAppends?.length, 1, "B should receive the points append");
  assert.equal(appendMsg.pointsAppends[0].startIndex, 2);
  assert.equal(appendMsg.pointsAppends[0].points[0][0], 20);

  // A mismatched append (wrong startIndex) must be ignored by the store.
  const badAppendOnB = waitFor(b.ws, "scene");
  a.ws.send(
    JSON.stringify({
      type: "scene",
      elements: [],
      files: {},
      pointsAppends: [{ ...strokeAppend, startIndex: 99, points: [[99, 99]], version: 3, versionNonce: 13 }],
    }),
  );
  await badAppendOnB;

  const cursorOnB = waitFor(b.ws, "cursor");
  a.ws.send(
    JSON.stringify({
      type: "cursor",
      pointer: { x: 123, y: 456, tool: "pointer" },
      button: "down",
      selectedElementIds: { [element.id]: true },
    }),
  );
  const cursor = await cursorOnB;
  assert.equal(cursor.pointer.x, 123, "B should receive A's live cursor");
  assert.equal(cursor.userId, "phone");

  const viewportOnB = waitFor(b.ws, "viewport");
  a.ws.send(JSON.stringify({ type: "viewport", scrollX: 123.5, scrollY: -45.25, zoom: 1.5 }));
  const viewport = await viewportOnB;
  assert.equal(viewport.scrollX, 123.5, "B should receive A's pan");
  assert.equal(viewport.zoom, 1.5, "B should receive A's zoom");

  await sleep(1800);
  const rawSaved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${ROOM}.json`), "utf8"));
  assert.equal(rawSaved.__enc, "aes256gcm:v1", "saved scene should be encrypted at rest");
  const encryptionKey = loadOrCreateKey(path.join(DATA_DIR, "server.key"));
  const saved = decryptJSON(rawSaved, encryptionKey);
  assert.equal(saved.elements.length, 2, "merged scene should contain the rectangle and the stroke");
  const savedRect = saved.elements.find((entry) => entry.id === element.id);
  assert.ok(savedRect, "scene should be persisted to disk");
  assert.equal(savedRect.x, 999, "persisted scene should contain the delta update");
  const savedStroke = saved.elements.find((entry) => entry.id === "stroke-1");
  assert.equal(savedStroke?.points?.length, 3, "persisted stroke should include appended points only");
  assert.equal(savedStroke?.points?.[2]?.[0], 20, "appended point should be persisted");
  assert.equal(saved.files["img-smoke"]?.id, "img-smoke", "image file should be persisted once");
  assert.equal(saved.viewport.scrollX, 123.5, "viewport should be persisted to disk");

  const late = await connect({ id: "tablet", name: "Tablet", color: { background: "#2f9e44", stroke: "#fff" } });
  assert.equal(late.init.elements[0].id, element.id, "late joiner should get the saved scene");
  assert.equal(late.init.elements[0].x, 999, "late joiner should get the merged delta");
  const lateStroke = late.init.elements.find((entry) => entry.id === "stroke-1");
  assert.equal(lateStroke?.points?.length, 3, "late joiner should get the appended stroke (bad append ignored)");
  assert.equal(late.init.files["img-smoke"]?.id, "img-smoke", "late joiner should get stored files");
  assert.equal(late.init.viewport.zoom, 1.5, "late joiner should get the shared viewport");

  a.ws.close();
  b.ws.close();
  late.ws.close();
  await sleep(100);
  console.log("PASS: join, delta scene sync, files, cursors, presence, persistence, late join");
} catch (error) {
  failed = true;
  console.error("FAIL:", error.message);
} finally {
  server.kill("SIGTERM");
  await sleep(200);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
