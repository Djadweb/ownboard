import crypto from "node:crypto";

/**
 * Minimal Model Context Protocol (MCP) server over Streamable HTTP.
 * Agents (Claude, Codex, Cursor, OpenCode, ...) connect to POST /mcp and
 * can list/create scenes and draw elements into them; edits are broadcast
 * to connected browsers live, exactly like a human collaborator's delta.
 */

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "excalidraw-tailnet-mcp", version: "1.0.0" };

const num = (value, fallback) => (Number.isFinite(value) ? value : fallback);
const rand31 = () => crypto.randomInt(0, 2 ** 31 - 1);

function validPoints(points) {
  if (!Array.isArray(points) || points.length === 0) return null;
  const valid = points.every(
    (point) =>
      Array.isArray(point) &&
      point.length >= 2 &&
      Number.isFinite(point[0]) &&
      Number.isFinite(point[1]),
  );
  return valid ? points.map((point) => [point[0], point[1]]) : null;
}

/** Expand a partial agent-supplied element into a full Excalidraw element. */
function normalizeElement(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Each element must be an object");
  }
  const type = typeof input.type === "string" && input.type ? input.type : "rectangle";
  const now = Date.now();

  const element = {
    type,
    x: num(input.x, 0),
    y: num(input.y, 0),
    width: num(input.width, type === "text" ? 280 : 160),
    height: num(input.height, type === "text" ? 32 : 90),
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: undefined,
    roundness: type === "freedraw" || type === "image" ? null : { type: 3 },
    seed: rand31(),
    version: 1,
    versionNonce: rand31(),
    isDeleted: false,
    boundElements: null,
    updated: now,
    link: null,
    locked: false,
  };
  Object.assign(element, input);

  // Authoritative fields always win over whatever the agent sent.
  element.id =
    typeof input.id === "string" && input.id ? input.id : crypto.randomUUID();
  element.type = type;
  element.version =
    Number.isInteger(input.version) && input.version >= 1 ? input.version : 1;
  element.versionNonce = Number.isFinite(input.versionNonce)
    ? input.versionNonce
    : rand31();
  element.isDeleted = false;
  element.updated = now;
  if (input.index === undefined) delete element.index;

  if (type === "text") {
    element.text = typeof input.text === "string" && input.text ? input.text : "Text";
    element.originalText = element.text;
    element.fontSize = num(input.fontSize, 20);
    element.fontFamily = input.fontFamily ?? 5;
    element.textAlign = input.textAlign || "left";
    element.verticalAlign = input.verticalAlign || "top";
    element.containerId = input.containerId ?? null;
    element.lineHeight = num(input.lineHeight, 1.25);
    element.autoResize = input.autoResize ?? true;
  }

  if (type === "freedraw") {
    const points = validPoints(input.points) || [
      [0, 0],
      [60, 40],
    ];
    element.points = points;
    element.pressures = Array.isArray(input.pressures) ? input.pressures : [];
    element.simulatePressure = input.simulatePressure ?? true;
    element.lastCommittedPoint = input.lastCommittedPoint ?? null;
    if (input.width === undefined || input.height === undefined) {
      const xs = points.map((point) => point[0]);
      const ys = points.map((point) => point[1]);
      if (input.width === undefined) element.width = Math.max(1, Math.max(...xs) - Math.min(...xs));
      if (input.height === undefined) element.height = Math.max(1, Math.max(...ys) - Math.min(...ys));
    }
  }

  if (type === "arrow" || type === "line") {
    element.points = validPoints(input.points) || [
      [0, 0],
      [element.width, 0],
    ];
    element.startBinding = input.startBinding ?? null;
    element.endBinding = input.endBinding ?? null;
    element.startArrowhead = input.startArrowhead ?? null;
    element.endArrowhead =
      type === "arrow" ? (input.endArrowhead === undefined ? "arrow" : input.endArrowhead) : null;
    element.elbowed = false;
  }

  if (type === "image") {
    element.fileId = input.fileId ?? null;
    element.status = input.status || "saved";
    element.scale = Array.isArray(input.scale) ? input.scale : [1, 1];
    element.crop = input.crop ?? null;
  }

  return element;
}

const TOOLS = [
  {
    name: "list_scenes",
    description:
      "List all scenes (and folders) saved on this server, newest first. Optionally filter by folderId.",
    inputSchema: {
      type: "object",
      properties: { folderId: { type: ["string", "null"] } },
    },
  },
  {
    name: "list_folders",
    description: "List scene folders on this server.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_folder",
    description: "Create a folder for organizing scenes.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "create_scene",
    description:
      "Create a new scene and return its roomId and opening URL path (/?room=<roomId>).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        folderId: { type: ["string", "null"] },
      },
    },
  },
  {
    name: "get_scene",
    description:
      "Get a scene's elements (full JSON), file ids, viewport and metadata. File contents are not included.",
    inputSchema: {
      type: "object",
      properties: { roomId: { type: "string" } },
      required: ["roomId"],
    },
  },
  {
    name: "add_elements",
    description:
      "Add Excalidraw elements to a scene; connected browsers see them live. Partial elements are completed with defaults. Types: rectangle, diamond, ellipse, text, arrow, line, freedraw, image (needs fileId).",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        elements: { type: "array", items: { type: "object" } },
      },
      required: ["roomId", "elements"],
    },
  },
  {
    name: "delete_elements",
    description: "Delete elements from a scene by id (soft-delete tombstones, propagates to clients).",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        elementIds: { type: "array", items: { type: "string" } },
      },
      required: ["roomId", "elementIds"],
    },
  },
  {
    name: "clear_scene",
    description: "Delete every element in a scene (soft-delete; clients update live).",
    inputSchema: {
      type: "object",
      properties: { roomId: { type: "string" } },
      required: ["roomId"],
    },
  },
  {
    name: "rename_scene",
    description: "Rename a scene.",
    inputSchema: {
      type: "object",
      properties: { roomId: { type: "string" }, name: { type: "string" } },
      required: ["roomId", "name"],
    },
  },
  {
    name: "move_scene",
    description: "Move a scene into a folder (folderId null = unfiled).",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        folderId: { type: ["string", "null"] },
      },
      required: ["roomId", "folderId"],
    },
  },
  {
    name: "delete_scene",
    description: "Delete a scene permanently (the default 'main' scene cannot be deleted).",
    inputSchema: {
      type: "object",
      properties: { roomId: { type: "string" } },
      required: ["roomId"],
    },
  },
];

const textResult = (data) => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});

const errorResult = (message) => ({
  content: [{ type: "text", text: String(message) }],
  isError: true,
});

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

export function registerMcp(app, { store, library, broadcast }) {
  const requireScene = (roomId) => {
    if (typeof roomId !== "string" || !roomId) throw new Error("roomId is required");
    library.sceneOrThrow(roomId);
    return roomId;
  };

  const setAndBroadcast = (roomId, elements, files = {}) => {
    const at = store.setDelta(roomId, elements, files);
    if (elements.length || Object.keys(files).length) {
      broadcast(roomId, { type: "scene", elements, files, from: "mcp", at });
    }
    return at;
  };

  async function executeTool(name, args) {
    switch (name) {
      case "list_folders":
        return { folders: library.listFolders() };

      case "create_folder":
        return library.createFolder(args.name);

      case "list_scenes": {
        let scenes = library.listScenes();
        if (args.folderId !== undefined && args.folderId !== null) {
          library.folderOrThrow(args.folderId);
          scenes = scenes.filter((scene) => scene.folderId === args.folderId);
        }
        return { scenes, folders: library.listFolders() };
      }

      case "create_scene": {
        const scene = library.createScene({
          name: args.name,
          folderId: args.folderId ?? null,
        });
        return { ...scene, url: `/?room=${scene.roomId}` };
      }

      case "get_scene": {
        const roomId = requireScene(args.roomId);
        const room = store.get(roomId);
        return {
          roomId,
          name: library.sceneSummary(roomId)?.name ?? roomId,
          folderId: library.sceneSummary(roomId)?.folderId ?? null,
          elementCount: room.elements.size,
          elements: [...room.elements.values()],
          fileIds: Object.keys(room.files),
          viewport: room.viewport,
          updatedAt: room.updatedAt,
        };
      }

      case "add_elements": {
        const roomId = requireScene(args.roomId);
        if (!Array.isArray(args.elements) || args.elements.length === 0) {
          throw new Error("elements must be a non-empty array");
        }
        if (args.elements.length > 1000) {
          throw new Error("elements is capped at 1000 per call");
        }
        const room = store.get(roomId);
        const normalized = args.elements.map((input) => {
          const element = normalizeElement(input);
          const existing = room.elements.get(element.id);
          if (existing && element.version <= existing.version) {
            element.version = existing.version + 1;
            element.versionNonce = rand31();
          }
          return element;
        });
        setAndBroadcast(roomId, normalized);
        return {
          ok: true,
          roomId,
          added: normalized.length,
          elementIds: normalized.map((element) => element.id),
        };
      }

      case "delete_elements": {
        const roomId = requireScene(args.roomId);
        if (!Array.isArray(args.elementIds) || args.elementIds.length === 0) {
          throw new Error("elementIds must be a non-empty array");
        }
        const room = store.get(roomId);
        const tombstones = [];
        for (const id of args.elementIds) {
          const existing = room.elements.get(id);
          if (!existing || existing.isDeleted) continue;
          tombstones.push({
            ...existing,
            isDeleted: true,
            version: existing.version + 1,
            versionNonce: rand31(),
            updated: Date.now(),
          });
        }
        setAndBroadcast(roomId, tombstones);
        return { ok: true, roomId, deleted: tombstones.length };
      }

      case "clear_scene": {
        const roomId = requireScene(args.roomId);
        const room = store.get(roomId);
        const tombstones = [...room.elements.values()]
          .filter((element) => !element.isDeleted)
          .map((element) => ({
            ...element,
            isDeleted: true,
            version: element.version + 1,
            versionNonce: rand31(),
            updated: Date.now(),
          }));
        setAndBroadcast(roomId, tombstones);
        return { ok: true, roomId, deleted: tombstones.length };
      }

      case "rename_scene":
        return library.renameScene(requireScene(args.roomId), { name: args.name });

      case "move_scene":
        return library.renameScene(requireScene(args.roomId), {
          folderId: args.folderId ?? null,
        });

      case "delete_scene": {
        const roomId = requireScene(args.roomId);
        const result = library.deleteScene(roomId);
        broadcast(roomId, { type: "deleted", roomId });
        return result;
      }

      default:
        return null; // unknown tool handled by caller
    }
  }

  async function handleOne(message) {
    if (
      !message ||
      typeof message !== "object" ||
      Array.isArray(message) ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string"
    ) {
      return rpcError(message?.id ?? null, -32600, "Invalid Request");
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    const id = hasId ? message.id : null;

    if (message.method.startsWith("notifications/")) return null;

    if (!hasId) return rpcError(null, -32600, "Invalid Request: missing id");

    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOLS[0];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions:
              "This server hosts Excalidraw scenes. Use list_scenes/create_scene to find or make a scene, then add_elements to draw into it; connected browsers update live.",
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      case "tools/call": {
        const params = message.params || {};
        const toolName = params.name;
        if (typeof toolName !== "string" || !TOOLS.some((tool) => tool.name === toolName)) {
          return rpcError(id, -32602, `Unknown tool: ${String(toolName)}`);
        }
        try {
          const data = await executeTool(toolName, params.arguments || {});
          if (data === null) return rpcError(id, -32602, `Unknown tool: ${toolName}`);
          return { jsonrpc: "2.0", id, result: textResult(data) };
        } catch (error) {
          return { jsonrpc: "2.0", id, result: errorResult(error.message) };
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${message.method}`);
    }
  }

  app.get("/mcp", (_req, res) => {
    res
      .status(405)
      .set("Allow", "POST, DELETE")
      .json(rpcError(null, -32000, "Method not allowed: this MCP server is stateless; use POST"));
  });

  app.post("/mcp", async (req, res) => {
    try {
      const body = req.body;
      if (Array.isArray(body)) {
        const responses = [];
        for (const message of body) {
          const response = await handleOne(message);
          if (response) responses.push(response);
        }
        if (responses.length === 0) return res.status(202).end();
        return res.json(responses);
      }
      const response = await handleOne(body);
      if (!response) return res.status(202).end();
      return res.json(response);
    } catch (error) {
      console.error("[mcp]", error);
      return res.status(500).json(rpcError(null, -32603, "Internal error"));
    }
  });
}
