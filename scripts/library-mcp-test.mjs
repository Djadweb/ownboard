import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const BASE_PORT = 3300 + Math.floor(Math.random() * 400);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "excali-library-test-"));
const DATA_DIR = path.join(DATA_ROOT, "rooms");
fs.mkdirSync(DATA_DIR, { recursive: true });

// Legacy plaintext scene written before encryption-at-rest existed.
const legacyElement = {
  id: "legacy-el",
  type: "rectangle",
  x: 5,
  y: 6,
  width: 50,
  height: 30,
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
  versionNonce: 42,
  isDeleted: false,
  seed: 7,
  roundness: null,
};
fs.writeFileSync(
  path.join(DATA_DIR, "legacy1.json"),
  JSON.stringify({ elements: [legacyElement], files: {}, viewport: null, updatedAt: 123 }),
);

const startServer = (port, dataDir, extraEnv = {}) => {
  const server = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dataDir, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  server.stderr.on("data", (chunk) => process.stderr.write(`[server:err] ${chunk}`));
  return server;
};

const stopServer = async (server, dataRoot) => {
  if (!server || server.exitCode !== null || server.signalCode) return;
  // Graceful stop via the stop-file (SIGTERM handlers don't run on Windows
  // when a process is terminated from outside).
  try {
    fs.writeFileSync(path.join(dataRoot, "stop"), "");
  } catch {
    // fall through to kill
  }
  const exited = await Promise.race([
    new Promise((resolve) => server.once("exit", () => resolve(true))),
    sleep(4000).then(() => false),
  ]);
  if (!exited) server.kill("SIGKILL");
  await sleep(150);
};

async function waitHealth(port, headers = {}) {
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { headers });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  throw new Error("server did not start");
}

function waitForMessage(ws, type, timeout = 6000) {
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

async function connectClient(port, roomId, user) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const initPromise = waitForMessage(ws, "init");
  ws.send(JSON.stringify({ type: "join", roomId, user }));
  const init = await initPromise;
  return { ws, init };
}

const api = async (port, method, pathname, body, headers = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
};

const mcpRaw = async (port, body, headers = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
};

const mcpCall = async (port, name, args, headers = {}) => {
  const { status, json } = await mcpRaw(
    port,
    { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name, arguments: args } },
    headers,
  );
  assert.equal(status, 200, `MCP ${name} HTTP status`);
  assert.ok(json?.result, `MCP ${name} result present`);
  const text = json.result.content?.[0]?.text;
  return text ? JSON.parse(text) : json.result.structuredContent;
};

const PORT = BASE_PORT;
let server = startServer(PORT, DATA_DIR);
let failed = false;

try {
  await waitHealth(PORT);
  assert.ok(fs.existsSync(path.join(DATA_ROOT, "server.key")), "encryption key should be created");

  // --- Library discovery + folders/scenes CRUD ---
  let lib = await api(PORT, "GET", "/api/library");
  assert.equal(lib.status, 200);
  const legacy = lib.data.scenes.find((s) => s.roomId === "legacy1");
  assert.ok(legacy, "legacy plaintext scene should be discovered");
  assert.equal(legacy.elementCount, 1);

  const badFolder = await api(PORT, "POST", "/api/folders", { name: "  " });
  assert.equal(badFolder.status, 400, "empty folder name rejected");

  const folderRes = await api(PORT, "POST", "/api/folders", { name: "Architecture" });
  assert.equal(folderRes.status, 201);
  const folder = folderRes.data;
  assert.ok(folder.id.startsWith("folder-"));

  const badScene = await api(PORT, "POST", "/api/scenes", { name: "X", folderId: "nope" });
  assert.equal(badScene.status, 404, "scene with unknown folder rejected");

  const scene1Res = await api(PORT, "POST", "/api/scenes", {
    name: "Homepage wireframe",
    folderId: folder.id,
  });
  assert.equal(scene1Res.status, 201);
  const scene1 = scene1Res.data;
  assert.match(scene1.roomId, /^homepage-wireframe-[0-9a-f]{6}$/);
  assert.equal(scene1.folderId, folder.id);

  const scene2Res = await api(PORT, "POST", "/api/scenes", {});
  assert.equal(scene2Res.status, 201);
  const scene2 = scene2Res.data;
  assert.match(scene2.roomId, /^scene-[0-9a-f]{6}$/);
  assert.equal(scene2.folderId, null);

  const renamed = await api(PORT, "PATCH", `/api/scenes/${scene1.roomId}`, { name: "Homepage v2" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.name, "Homepage v2");

  const renamedFolder = await api(PORT, "PATCH", `/api/folders/${folder.id}`, { name: "Arch" });
  assert.equal(renamedFolder.data.name, "Arch");
  assert.equal(renamedFolder.data.sceneCount, 1);

  // --- Encrypted persistence: draw, wait for save, inspect the file ---
  const a = await connectClient(PORT, scene1.roomId, {
    id: "a",
    name: "A",
    color: { background: "#e03131", stroke: "#fff" },
  });
  const rect = { ...legacyElement, id: "rect-1", x: 10, y: 20, versionNonce: 777 };
  const ackPromise = waitForMessage(a.ws, "ack");
  a.ws.send(JSON.stringify({ type: "scene", elements: [rect], files: {} }));
  await ackPromise;
  await sleep(1000);

  const rawFile = fs.readFileSync(path.join(DATA_DIR, `${scene1.roomId}.json`), "utf8");
  const parsedFile = JSON.parse(rawFile);
  assert.equal(parsedFile.__enc, "aes256gcm:v1", "scene file should be encrypted at rest");
  assert.ok(!rawFile.includes('"rectangle"'), "scene file must not contain plaintext elements");

  lib = await api(PORT, "GET", "/api/library");
  const scene1After = lib.data.scenes.find((s) => s.roomId === scene1.roomId);
  assert.equal(scene1After.elementCount, 1, "library should report the saved element");
  assert.ok(scene1After.updatedAt > 0, "library should track updatedAt");
  a.ws.close();

  // --- Legacy plaintext migration: readable, then encrypted on next save ---
  const legacyClient = await connectClient(PORT, "legacy1", {
    id: "l",
    name: "L",
    color: { background: "#1971c2", stroke: "#fff" },
  });
  assert.equal(legacyClient.init.elements.length, 1, "legacy plaintext scene should load");
  const legacyAck = waitForMessage(legacyClient.ws, "ack");
  legacyClient.ws.send(
    JSON.stringify({
      type: "scene",
      elements: [{ ...legacyElement, x: 555, version: 2, versionNonce: 43 }],
      files: {},
    }),
  );
  await legacyAck;
  await sleep(1000);
  const legacyParsed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "legacy1.json"), "utf8"));
  assert.equal(legacyParsed.__enc, "aes256gcm:v1", "legacy scene should be encrypted after save");
  legacyClient.ws.close();

  // --- Folder deletion unfiles its scenes ---
  const delFolder = await api(PORT, "DELETE", `/api/folders/${folder.id}`);
  assert.equal(delFolder.status, 200);
  lib = await api(PORT, "GET", "/api/library");
  assert.equal(lib.data.folders.length, 0);
  assert.equal(
    lib.data.scenes.find((s) => s.roomId === scene1.roomId).folderId,
    null,
    "scenes of a deleted folder become unfiled",
  );

  // --- Scene deletion: gone from library, file removed, joiners told ---
  const delScene = await api(PORT, "DELETE", `/api/scenes/${scene2.roomId}`);
  assert.equal(delScene.status, 200);
  assert.ok(!fs.existsSync(path.join(DATA_DIR, `${scene2.roomId}.json`)), "scene file removed");
  const ghost = await connectClient(PORT, scene2.roomId, {
    id: "g",
    name: "G",
    color: { background: "#2f9e44", stroke: "#fff" },
  });
  assert.equal(ghost.init.deleted, true, "joining a deleted scene should be flagged");
  ghost.ws.close();

  // Default scene is protected.
  const mainClient = await connectClient(PORT, "main", {
    id: "m",
    name: "M",
    color: { background: "#9c36b5", stroke: "#fff" },
  });
  mainClient.ws.close();
  const delMain = await api(PORT, "DELETE", "/api/scenes/main");
  assert.equal(delMain.status, 400, "default scene cannot be deleted");

  // --- MCP over HTTP ---
  const initRes = await mcpRaw(PORT, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.result.protocolVersion, "2025-06-18");
  assert.ok(initRes.json.result.serverInfo.name.includes("excalidraw"));

  const notif = await mcpRaw(PORT, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif.status, 202, "notifications are accepted with 202");

  const toolsRes = await mcpRaw(PORT, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const toolNames = toolsRes.json.result.tools.map((tool) => tool.name);
  for (const expected of ["list_scenes", "create_scene", "add_elements", "get_scene", "delete_elements", "clear_scene"]) {
    assert.ok(toolNames.includes(expected), `tools/list should include ${expected}`);
  }

  // Agent creates a scene and draws live into it while a browser watches.
  const created = await mcpCall(PORT, "create_scene", { name: "Agent sketch" });
  assert.ok(created.roomId, "MCP create_scene returns roomId");

  const watcher = await connectClient(PORT, created.roomId, {
    id: "w",
    name: "Watcher",
    color: { background: "#f76707", stroke: "#fff" },
  });
  const liveScenePromise = waitForMessage(watcher.ws, "scene");
  const added = await mcpCall(PORT, "add_elements", {
    roomId: created.roomId,
    elements: [
      { type: "rectangle", x: 10, y: 20, width: 160, height: 80 },
      { type: "text", text: "Hello agent", x: 10, y: 130 },
    ],
  });
  assert.equal(added.added, 2);
  assert.equal(added.elementIds.length, 2);
  const live = await liveScenePromise;
  assert.equal(live.elements.length, 2, "watching browser should receive MCP-drawn elements live");
  assert.equal(live.from, "mcp");

  const got = await mcpCall(PORT, "get_scene", { roomId: created.roomId });
  assert.equal(got.elementCount, 2);
  assert.ok(got.elements.some((el) => el.type === "text" && el.text === "Hello agent"));

  const deletedEls = await mcpCall(PORT, "delete_elements", {
    roomId: created.roomId,
    elementIds: [added.elementIds[0]],
  });
  assert.equal(deletedEls.deleted, 1);
  const afterDelete = await mcpCall(PORT, "get_scene", { roomId: created.roomId });
  assert.equal(
    afterDelete.elements.find((el) => el.id === added.elementIds[0]).isDeleted,
    true,
    "deleted element becomes a tombstone",
  );

  const cleared = await mcpCall(PORT, "clear_scene", { roomId: created.roomId });
  assert.equal(cleared.deleted, 1, "clear deletes the remaining live element");
  const afterClear = await mcpCall(PORT, "get_scene", { roomId: created.roomId });
  assert.ok(afterClear.elements.every((el) => el.isDeleted), "all elements tombstoned after clear");
  watcher.ws.close();

  const renamedMcp = await mcpCall(PORT, "rename_scene", {
    roomId: created.roomId,
    name: "Agent sketch v2",
  });
  assert.equal(renamedMcp.name, "Agent sketch v2");

  const unknown = await mcpRaw(PORT, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "nope", arguments: {} },
  });
  assert.equal(unknown.json.error.code, -32602, "unknown tool is a JSON-RPC error");

  const getMcp = await fetch(`http://127.0.0.1:${PORT}/mcp`);
  assert.equal(getMcp.status, 405, "GET /mcp is rejected (stateless POST server)");

  const agentRoomId = created.roomId;
  await stopServer(server, DATA_ROOT);

  // --- Restart: encrypted scenes survive ---
  server = startServer(PORT, DATA_DIR);
  await waitHealth(PORT);
  const rejoined = await connectClient(PORT, agentRoomId, {
    id: "r",
    name: "R",
    color: { background: "#0c8599", stroke: "#fff" },
  });
  assert.equal(rejoined.init.elements.length, 2, "MCP scene elements persist across restart");
  rejoined.ws.close();

  const legacyAgain = await connectClient(PORT, "legacy1", {
    id: "l2",
    name: "L2",
    color: { background: "#1971c2", stroke: "#fff" },
  });
  assert.equal(legacyAgain.init.elements[0].x, 555, "migrated legacy scene persists across restart");
  legacyAgain.ws.close();
  await stopServer(server, DATA_ROOT);

  // --- Access code protects REST + MCP (cookie, query, or Bearer) ---
  const CODE_PORT = PORT + 17;
  const DATA_ROOT2 = fs.mkdtempSync(path.join(os.tmpdir(), "excali-code-test-"));
  const codeServer = startServer(CODE_PORT, path.join(DATA_ROOT2, "rooms"), {
    ACCESS_CODE: "secret123",
  });
  try {
    await waitHealth(CODE_PORT, { Authorization: "Bearer secret123" });
    const denied = await api(CODE_PORT, "GET", "/api/library");
    assert.equal(denied.status, 401, "library requires the access code");

    const allowed = await api(CODE_PORT, "GET", "/api/library", undefined, {
      Authorization: "Bearer secret123",
    });
    assert.equal(allowed.status, 200, "Bearer token unlocks the library API");

    const mcpDenied = await mcpRaw(CODE_PORT, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(mcpDenied.status, 401, "MCP requires the access code");

    const mcpAllowed = await mcpRaw(
      CODE_PORT,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { Authorization: "Bearer secret123" },
    );
    assert.equal(mcpAllowed.status, 200, "Bearer token unlocks MCP");
    assert.ok(mcpAllowed.json.result.tools.length > 0);
  } finally {
    await stopServer(codeServer, DATA_ROOT2);
    fs.rmSync(DATA_ROOT2, { recursive: true, force: true });
  }

  console.log("PASS: library CRUD, folders, encrypted persistence + migration, MCP tools, access-code protection");
} catch (error) {
  failed = true;
  console.error("FAIL:", error.message);
} finally {
  if (server) await stopServer(server, DATA_ROOT);
  fs.rmSync(DATA_ROOT, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
