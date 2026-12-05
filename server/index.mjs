import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import compression from "compression";
import { WebSocketServer, WebSocket } from "ws";
import { Worker } from "node:worker_threads";
import { decode as msgpackDecode, encode as msgpackEncode } from "@msgpack/msgpack";
import { loadOrCreateKey, encryptJSON, decryptJSON } from "./crypto.mjs";
import { LibraryStore } from "./library.mjs";
import { registerMcp } from "./mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data", "rooms"));
// Library index + encryption key live beside the rooms dir (data/ by default).
const DATA_ROOT =
  path.basename(DATA_DIR) === "rooms" ? path.dirname(DATA_DIR) : DATA_DIR;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const ACCESS_CODE = (process.env.ACCESS_CODE || "").trim();
const MAX_PAYLOAD = 32 * 1024 * 1024; // 32 MB (images are base64)
const SAVE_DELAY = 250; // ms

const COLORS = [
  { background: "#e03131", stroke: "#ffffff" },
  { background: "#2f9e44", stroke: "#ffffff" },
  { background: "#1971c2", stroke: "#ffffff" },
  { background: "#9c36b5", stroke: "#ffffff" },
  { background: "#f76707", stroke: "#ffffff" },
  { background: "#0c8599", stroke: "#ffffff" },
];

const cleanRoomId = (raw) => {
  const id = typeof raw === "string" ? raw.trim().slice(0, 64) : "";
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : "main";
};

const colorFor = (seed) => {
  let hash = 0;
  for (const char of String(seed)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length];
};

const validColor = (color) => {
  if (!color || typeof color !== "object") return null;
  const background = String(color.background || "");
  const stroke = String(color.stroke || "");
  const hex = /^#[0-9a-f]{6}$/i;
  return hex.test(background) && hex.test(stroke) ? { background, stroke } : null;
};

const readCookie = (header, name) => {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
};

class RoomStore {
  constructor(dir, encryptionKey = null) {
    this.dir = dir;
    this.key = encryptionKey;
    this.rooms = new Map();
    this.timers = new Map();
    this.onSave = null; // (id, updatedAt) => void — wired to the library index
    this.isDeleted = null; // (id) => boolean — wired to the library index
    this.saveWorker = null;
    this.saveSeq = 0;
    this.pendingSaves = new Map(); // seq -> { id, updatedAt, resolve }
    fs.mkdirSync(dir, { recursive: true });
    this.startSaveWorker();
  }

  startSaveWorker() {
    if (!this.key) return;
    try {
      this.saveWorker = new Worker(new URL("./saveWorker.mjs", import.meta.url));
      this.saveWorker.on("message", (message) => this.handleSaveAck(message));
      this.saveWorker.on("error", (error) => {
        console.error("[store] save worker failed, falling back to sync saves:", error.message);
        this.saveWorker = null;
        this.failPendingSaves();
      });
      this.saveWorker.postMessage({ type: "init", keyHex: this.key.toString("hex") });
    } catch (error) {
      console.error("[store] could not start save worker, using sync saves:", error.message);
      this.saveWorker = null;
    }
  }

  handleSaveAck(message) {
    if (message?.type !== "saved") return;
    const pending = this.pendingSaves.get(message.seq);
    if (!pending) return;
    this.pendingSaves.delete(message.seq);
    if (message.ok) {
      this.onSave?.(pending.id, pending.updatedAt);
      broadcastSaved(pending.id, pending.updatedAt);
    } else {
      console.error(`[store] worker save ${pending.id} failed: ${message.error}; retrying sync`);
      this.writeSync(pending.id);
    }
    pending.resolve();
  }

  failPendingSaves() {
    for (const pending of this.pendingSaves.values()) {
      this.writeSync(pending.id);
      pending.resolve();
    }
    this.pendingSaves.clear();
  }

  snapshot(id) {
    const room = this.rooms.get(id);
    if (!room) return null;
    return {
      elements: [...room.elements.values()],
      files: { ...room.files },
      viewport: room.viewport ? { ...room.viewport } : null,
      updatedAt: room.updatedAt,
    };
  }

  writeSync(id) {
    const snapshot = this.snapshot(id);
    if (!snapshot) return;
    try {
      const target = this.file(id);
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(encryptJSON(snapshot, this.key)));
      fs.renameSync(tmp, target);
      this.onSave?.(id, snapshot.updatedAt);
      broadcastSaved(id, snapshot.updatedAt);
    } catch (error) {
      console.error(`[store] save ${id}:`, error.message);
    }
  }

  async flushAsync(timeoutMs = 3000) {
    const pending = [...this.rooms.keys()].map((id) => this.save(id));
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    if (this.saveWorker) {
      try {
        await this.saveWorker.terminate();
      } catch {
        // already gone
      }
      this.saveWorker = null;
    }
  }

  file(id) {
    return path.join(this.dir, `${id}.json`);
  }

  get(id) {
    if (!this.rooms.has(id)) {
      const room = { elements: new Map(), files: {}, viewport: null, updatedAt: 0 };
      try {
        const raw = JSON.parse(fs.readFileSync(this.file(id), "utf8"));
        const parsed = decryptJSON(raw, this.key);
        if (!parsed) throw new Error("decryption failed (wrong or missing server.key?)");
        if (Array.isArray(parsed.elements)) {
          for (const element of parsed.elements) {
            if (element && typeof element.id === "string") room.elements.set(element.id, element);
          }
        }
        if (parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files)) {
          room.files = parsed.files;
        }
        if (parsed.viewport && typeof parsed.viewport === "object") {
          const { scrollX, scrollY, zoom } = parsed.viewport;
          if ([scrollX, scrollY, zoom].every((value) => typeof value === "number" && Number.isFinite(value))) {
            room.viewport = { scrollX, scrollY, zoom };
          }
        }
        room.updatedAt = Number(parsed.updatedAt) || 0;
      } catch (error) {
        if (error.code !== "ENOENT") console.error(`[store] load ${id}:`, error.message);
      }
      this.rooms.set(id, room);
    }
    return this.rooms.get(id);
  }

  scheduleSave(id, delay = SAVE_DELAY) {
    if (this.timers.has(id)) clearTimeout(this.timers.get(id));
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        this.save(id);
      }, delay),
    );
  }

  /**
   * Merge a delta (only changed elements/files) into the room.
   * Per-element conflict rule matches the clients: higher version wins,
   * ties go to the lower versionNonce. Tombstones are kept.
   * Freehand appends are applied only when the stored point count matches
   * the sender's startIndex exactly; otherwise they are skipped and the
   * sender's periodic full resync heals any divergence.
   */
  setDelta(id, deltaElements, deltaFiles, pointsAppends = []) {
    if (this.isDeleted?.(id)) return 0;
    const room = this.get(id);
    for (const element of deltaElements) {
      if (
        !element ||
        typeof element !== "object" ||
        typeof element.id !== "string" ||
        element.id.length === 0 ||
        element.id.length > 128 ||
        !Number.isFinite(element.version) ||
        !Number.isFinite(element.versionNonce)
      ) {
        continue;
      }
      const existing = room.elements.get(element.id);
      if (
        !existing ||
        element.version > existing.version ||
        (element.version === existing.version && element.versionNonce < existing.versionNonce)
      ) {
        room.elements.set(element.id, element);
      }
    }
    if (deltaFiles && typeof deltaFiles === "object") {
      for (const [fileId, file] of Object.entries(deltaFiles)) {
        if (file && typeof file === "object" && typeof file.dataURL === "string") {
          room.files[fileId] = file;
        }
      }
    }
    for (const append of Array.isArray(pointsAppends) ? pointsAppends : []) {
      if (!append || typeof append !== "object") continue;
      const { id: elementId, startIndex, points, pressures, version, versionNonce } = append;
      if (
        typeof elementId !== "string" ||
        !Number.isInteger(startIndex) ||
        startIndex < 0 ||
        !Array.isArray(points) ||
        points.length === 0 ||
        points.length > 10000 ||
        !Number.isFinite(version) ||
        !Number.isFinite(versionNonce)
      ) {
        continue;
      }
      if (
        !points.every(
          (point) =>
            Array.isArray(point) &&
            point.length >= 2 &&
            Number.isFinite(point[0]) &&
            Number.isFinite(point[1]),
        )
      ) {
        continue;
      }
      const existing = room.elements.get(elementId);
      if (!existing || existing.type !== "freedraw" || existing.isDeleted) continue;
      const existingPoints = Array.isArray(existing.points) ? existing.points : [];
      if (existingPoints.length !== startIndex) continue;
      if (version <= existing.version) continue;
      const numOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);
      room.elements.set(elementId, {
        ...existing,
        points: [...existingPoints, ...points],
        pressures: [
          ...(Array.isArray(existing.pressures) ? existing.pressures : []),
          ...(Array.isArray(pressures) ? pressures.filter((n) => Number.isFinite(n)) : []),
        ],
        x: numOr(append.x, existing.x),
        y: numOr(append.y, existing.y),
        width: numOr(append.width, existing.width),
        height: numOr(append.height, existing.height),
        angle: numOr(append.angle, existing.angle),
        version,
        versionNonce,
        updated: numOr(append.updated, Date.now()),
      });
    }
    room.updatedAt = Date.now();
    this.scheduleSave(id);
    return room.updatedAt;
  }


  setViewport(id, viewport) {
    if (this.isDeleted?.(id)) return;
    const room = this.get(id);
    room.viewport = viewport;
    // Panning should not hammer the disk; only save after the user stops.
    this.scheduleSave(id, 1500);
  }

  /**
   * Persist a room snapshot. With a save worker, encryption + disk I/O happen
   * off the main thread and the returned promise resolves on ack; without
   * one, this writes synchronously. Callback order (onSave, then the
   * "saved" broadcast) matches the previous synchronous behavior.
   */
  save(id) {
    const room = this.rooms.get(id);
    if (!room) return Promise.resolve();
    if (!this.saveWorker) {
      this.writeSync(id);
      return Promise.resolve();
    }
    const snapshot = this.snapshot(id);
    const seq = ++this.saveSeq;
    return new Promise((resolve) => {
      this.pendingSaves.set(seq, { id, updatedAt: snapshot.updatedAt, resolve });
      try {
        this.saveWorker.postMessage({
          type: "save",
          seq,
          id,
          target: this.file(id),
          payload: snapshot,
        });
      } catch (error) {
        this.pendingSaves.delete(seq);
        console.error(`[store] posting save ${id} failed, writing sync:`, error.message);
        this.writeSync(id);
        resolve();
      }
    });
  }

  /** Element count without forcing the room into memory. */
  peekElementCount(id) {
    const loaded = this.rooms.get(id);
    if (loaded) return loaded.elements.size;
    try {
      const parsed = decryptJSON(JSON.parse(fs.readFileSync(this.file(id), "utf8")), this.key);
      return Array.isArray(parsed?.elements) ? parsed.elements.length : 0;
    } catch {
      return 0;
    }
  }

  deleteRoom(id) {
    if (this.timers.has(id)) {
      clearTimeout(this.timers.get(id));
      this.timers.delete(id);
    }
    this.rooms.delete(id);
    try {
      fs.unlinkSync(this.file(id));
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`[store] delete ${id}:`, error.message);
    }
  }

  flush() {
    for (const id of [...this.rooms.keys()]) void this.save(id);
  }
}

const encryptionKey = loadOrCreateKey(path.join(DATA_ROOT, "server.key"));
const store = new RoomStore(DATA_DIR, encryptionKey);
const library = new LibraryStore(DATA_ROOT, DATA_DIR, store);
store.onSave = (id, at) => library.touchScene(id, at);
store.isDeleted = (id) => library.isDeleted(id);
const clients = new Map(); // ws -> { roomId, user, lastCursorAt, binary }

const send = (ws, message) => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(clients.get(ws)?.binary ? msgpackEncode(message) : JSON.stringify(message));
  }
};

const broadcast = (roomId, message, except) => {
  if (!roomId) return;
  let jsonPayload = null;
  let binaryPayload = null;
  for (const [ws, client] of clients) {
    if (client.roomId === roomId && ws !== except && ws.readyState === WebSocket.OPEN) {
      if (client.binary) {
        binaryPayload ??= msgpackEncode(message);
        ws.send(binaryPayload);
      } else {
        jsonPayload ??= JSON.stringify(message);
        ws.send(jsonPayload);
      }
    }
  }
};

const usersIn = (roomId) => {
  const users = [];
  if (!roomId) return users;
  for (const client of clients.values()) {
    if (client.roomId === roomId) users.push({ ...client.user });
  }
  return users;
};

function broadcastSaved(roomId, at) {
  broadcast(roomId, { type: "saved", roomId, at });
}

const loginPage = (error = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Private canvas</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121316;color:#e8e8ed;font:16px system-ui,sans-serif}
form{background:#1e1f24;padding:32px;border:1px solid #33343b;border-radius:16px;width:min(360px,90vw)}
h1{font-size:20px;margin:0 0 8px}p{color:#a0a2ad;margin:0 0 20px;font-size:14px}
input{width:100%;padding:12px;border-radius:8px;border:1px solid #3a3b44;background:#15161a;color:#fff;font-size:16px}
button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:8px;background:#6965db;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
.err{color:#ff8787;margin-top:12px;font-size:14px}
</style></head><body><form method="post" action="/login">
<h1>Private canvas</h1><p>Enter the access code to open this whiteboard.</p>
<input name="code" type="password" autocomplete="current-password" autofocus placeholder="Access code" required>
<button type="submit">Open whiteboard</button>
${error ? `<div class="err">${error}</div>` : ""}
</form></body></html>`;

const app = express();
app.disable("x-powered-by");
app.use(compression());
app.use((req, res, next) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  // The app shell must never be cached, or a deploy leaves clients running
  // an old bundle until a hard refresh (or forever, in an installed PWA).
  if (req.path === "/" || req.path.endsWith(".html")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
  next();
});
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: "32mb" }));

if (ACCESS_CODE) {
  app.use((req, res, next) => {
    const bearer = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length)
      : null;
    const provided = req.query.code ?? bearer ?? readCookie(req.headers.cookie, "excali_code");
    if (String(provided ?? "") === ACCESS_CODE) {
      // A shared ?code= link must also set the cookie, otherwise the page's
      // asset/WebSocket requests (which don't carry the query string) fail.
      if (req.query.code) {
        res.setHeader(
          "Set-Cookie",
          `excali_code=${encodeURIComponent(ACCESS_CODE)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`,
        );
      }
      return next();
    }
    if (req.path === "/login" && req.method === "POST") {
      if (String(req.body?.code ?? "") === ACCESS_CODE) {
        res.setHeader(
          "Set-Cookie",
          `excali_code=${encodeURIComponent(ACCESS_CODE)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`,
        );
        return res.redirect(302, "/");
      }
      return res.status(401).type("html").send(loginPage("Incorrect code. Try again."));
    }
    if (req.path === "/login") return res.type("html").send(loginPage());
    return res.status(401).type("html").send(loginPage());
  });
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, rooms: store.rooms.size, uptime: Math.round(process.uptime()) });
});

// --- Scene library: unlimited scenes & folders (saved on this server) -----
const libraryError = (error, res) => {
  const status = error.status || 500;
  if (status >= 500) console.error("[library]", error);
  res.status(status).json({ error: error.message || "Request failed" });
};

app.get("/api/library", (_req, res) => {
  res.json({ folders: library.listFolders(), scenes: library.listScenes() });
});

app.post("/api/folders", (req, res) => {
  try {
    res.status(201).json(library.createFolder(req.body?.name));
  } catch (error) {
    libraryError(error, res);
  }
});

app.patch("/api/folders/:id", (req, res) => {
  try {
    res.json(library.renameFolder(req.params.id, req.body?.name));
  } catch (error) {
    libraryError(error, res);
  }
});

app.delete("/api/folders/:id", (req, res) => {
  try {
    res.json(library.deleteFolder(req.params.id));
  } catch (error) {
    libraryError(error, res);
  }
});

app.post("/api/scenes", (req, res) => {
  try {
    res.status(201).json(library.createScene(req.body || {}));
  } catch (error) {
    libraryError(error, res);
  }
});

app.patch("/api/scenes/:id", (req, res) => {
  try {
    res.json(library.renameScene(req.params.id, req.body || {}));
  } catch (error) {
    libraryError(error, res);
  }
});

app.delete("/api/scenes/:id", (req, res) => {
  try {
    const result = library.deleteScene(req.params.id);
    broadcast(req.params.id, { type: "deleted", roomId: req.params.id });
    res.json(result);
  } catch (error) {
    libraryError(error, res);
  }
});

// MCP server for AI agents (POST /mcp). Registered before the SPA fallback.
registerMcp(app, { store, library, broadcast });

// Clean JSON errors for API/MCP clients (malformed bodies etc.).
app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error?.type === "entity.parse.failed" || error instanceof SyntaxError) {
    return res.status(400).json({ error: "Invalid JSON" });
  }
  console.error("[http]", error);
  return res.status(500).json({ error: "Internal server error" });
});

// Last-resort resilience: a stray socket/stream error must not kill the
// long-lived server (all scene saves are atomic + debounced anyway).
process.on("uncaughtException", (error) => {
  console.error("[fatal] uncaughtException (continuing):", error);
});
process.on("unhandledRejection", (error) => {
  console.error("[fatal] unhandledRejection (continuing):", error);
});

if (fs.existsSync(path.join(DIST, "index.html"))) {
  app.use(
    express.static(DIST, {
      index: false,
      maxAge: "1h",
      setHeaders(res, filePath) {
        // Vite fingerprints everything under /assets, so it is safe to cache forever.
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
        if (filePath.endsWith("index.html")) {
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
        }
      },
    }),
  );
  app.get("*", (_req, res) => {
    // Never cache the shell, so a rebuild shows up on the next reload.
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.sendFile(path.join(DIST, "index.html"), (error) => {
      if (error && !res.headersSent) {
        res.status(503).type("html").send("<h1>Rebuilding…</h1><p>Reload in a few seconds.</p>");
      }
    });
  });
} else {
  app.get("*", (_req, res) =>
    res
      .status(200)
      .type("html")
      .send("<h1>Ownboard</h1><p>Frontend not built yet. Run <code>npm run build</code>.</p>"),
  );
}

const server = http.createServer(app);
server.on("clientError", (error, socket) => {
  console.error("[http] clientError:", error.message);
  socket.destroy();
});
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

server.on("upgrade", (req, socket, head) => {
  let pathname = "";
  let searchParams = new URLSearchParams();
  try {
    const url = new URL(req.url || "/", "http://localhost");
    pathname = url.pathname;
    searchParams = url.searchParams;
  } catch {
    socket.destroy();
    return;
  }

  if (pathname !== "/ws") {
    socket.destroy();
    return;
  }

  if (ACCESS_CODE) {
    const bearer = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length)
      : null;
    const provided =
      searchParams.get("code") || bearer || readCookie(req.headers.cookie, "excali_code");
    if (String(provided ?? "") !== ACCESS_CODE) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
  }

  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

wss.on("connection", (ws) => {
  ws.isAlive = true;
  clients.set(ws, { roomId: null, user: null, lastCursorAt: 0, binary: false });

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw, isBinary) => {
    let msg;
    try {
      if (isBinary) {
        msg = msgpackDecode(new Uint8Array(raw));
        const entry = clients.get(ws);
        if (entry) entry.binary = true;
      } else {
        msg = JSON.parse(raw.toString());
      }
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;
    const client = clients.get(ws);
    if (!client) return;

    switch (msg.type) {
      case "join": {
        const roomId = cleanRoomId(msg.roomId);
        const id =
          typeof msg.user?.id === "string" && msg.user.id.length <= 64
            ? msg.user.id
            : crypto.randomUUID();
        const user = {
          id,
          name: String(msg.user?.name || "Guest").slice(0, 32) || "Guest",
          color: validColor(msg.user?.color) || colorFor(id),
        };
        const previousRoom = client.roomId;
        client.roomId = roomId;
        client.user = user;

        if (library.isDeleted(roomId)) {
          send(ws, {
            type: "init",
            roomId,
            deleted: true,
            elements: [],
            files: {},
            viewport: null,
            users: [],
            savedAt: 0,
          });
          break;
        }
        library.ensureScene(roomId);

        const room = store.get(roomId);
        send(ws, {
          type: "init",
          roomId,
          elements: [...room.elements.values()],
          files: room.files,
          viewport: room.viewport,
          users: usersIn(roomId),
          savedAt: room.updatedAt,
        });
        if (previousRoom && previousRoom !== roomId) {
          broadcast(previousRoom, { type: "presence", users: usersIn(previousRoom) });
        }
        broadcast(roomId, { type: "presence", users: usersIn(roomId) }, ws);
        break;
      }

      case "user": {
        if (!client.roomId || !client.user) return;
        const id = client.user.id;
        client.user = {
          id,
          name: String(msg.user?.name || "Guest").slice(0, 32) || "Guest",
          color: validColor(msg.user?.color) || client.user.color,
        };
        broadcast(client.roomId, { type: "presence", users: usersIn(client.roomId) });
        break;
      }

      case "scene": {
        if (!client.roomId) return;
        // Delta: only the elements/files that changed. Broadcast as received;
        // the store merges per element with the same conflict rules.
        const elements = Array.isArray(msg.elements) ? msg.elements.slice(0, 20000) : null;
        if (!elements) return;
        const files =
          msg.files && typeof msg.files === "object" && !Array.isArray(msg.files) ? msg.files : {};
        const pointsAppends = Array.isArray(msg.pointsAppends)
          ? msg.pointsAppends.slice(0, 5000)
          : [];
        const at = store.setDelta(client.roomId, elements, files, pointsAppends);
        broadcast(
          client.roomId,
          { type: "scene", elements, files, pointsAppends, from: client.user.id, at },
          ws,
        );
        send(ws, { type: "ack", roomId: client.roomId, at });
        break;
      }

      case "cursor": {
        if (!client.roomId) return;
        const now = Date.now();
        if (now - client.lastCursorAt < 25) return;
        client.lastCursorAt = now;
        const pointer = msg.pointer;
        if (!pointer || typeof pointer.x !== "number" || typeof pointer.y !== "number") return;
        const selected = msg.selectedElementIds;
        broadcast(
          client.roomId,
          {
            type: "cursor",
            userId: client.user.id,
            pointer: {
              x: pointer.x,
              y: pointer.y,
              tool: pointer.tool === "laser" ? "laser" : "pointer",
            },
            button: msg.button === "down" ? "down" : "up",
            selectedElementIds:
              selected && typeof selected === "object" && !Array.isArray(selected) ? selected : {},
          },
          ws,
        );
        break;
      }

      case "viewport": {
        if (!client.roomId) return;
        const { scrollX, scrollY, zoom } = msg;
        if (![scrollX, scrollY, zoom].every((value) => typeof value === "number" && Number.isFinite(value))) {
          return;
        }
        if (zoom < 0.05 || zoom > 30) return;
        const viewport = { scrollX, scrollY, zoom };
        store.setViewport(client.roomId, viewport);
        broadcast(
          client.roomId,
          { type: "viewport", userId: client.user.id, ...viewport },
          ws,
        );
        break;
      }

      default:
        break;
    }
  });

  ws.on("close", () => {
    const client = clients.get(ws);
    clients.delete(ws);
    if (client?.roomId) broadcast(client.roomId, { type: "presence", users: usersIn(client.roomId) });
  });

  ws.on("error", (error) => console.error("[ws]", error.message));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
heartbeat.unref?.();

async function shutdown() {
  clearInterval(stopWatcher);
  try {
    await store.flushAsync(3000);
  } catch (error) {
    console.error("[ownboard] flush on shutdown failed:", error.message);
  }
  library.save();
  clearInterval(heartbeat);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Windows note: kill(SIGTERM)/Stop-Process -Force terminate without running
// signal handlers, so scripts stop us gracefully by creating data/STOP.
const STOP_FILE = path.join(DATA_ROOT, "stop");
const stopWatcher = setInterval(() => {
  if (fs.existsSync(STOP_FILE)) {
    try {
      fs.unlinkSync(STOP_FILE);
    } catch {
      // ignore
    }
    shutdown();
  }
}, 500);

server.listen(PORT, HOST, () => {
  console.log(`[ownboard] ready at http://${HOST}:${PORT}`);
  console.log(`[ownboard] scenes saved in ${DATA_DIR}`);
  console.log(
    ACCESS_CODE ? "[ownboard] access code: enabled" : "[ownboard] access code: disabled",
  );
});
