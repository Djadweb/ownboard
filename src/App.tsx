import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { CollabClient, type ConnectionStatus, type User } from "./collab";
import { loadCachedScene } from "./sceneCache";

// The editor runtime (and its menu) is code-split: the app shell paints
// first, then the Excalidraw chunk loads. Type-only usage costs nothing.
type ExcalidrawModule = typeof import("@excalidraw/excalidraw");
import "./styles.css";

const DEFAULT_ROOM = "main";
const ID_KEY = "ownboard:id";
const NAME_KEY = "ownboard:name";
const CODE_KEY = "ownboard:code";
const LEGACY_ID_KEY = "excalidraw-tailnet:id";
const LEGACY_NAME_KEY = "excalidraw-tailnet:name";
const LEGACY_CODE_KEY = "excalidraw-tailnet:code";
const COLORS = [
  { background: "#e03131", stroke: "#ffffff" },
  { background: "#2f9e44", stroke: "#ffffff" },
  { background: "#1971c2", stroke: "#ffffff" },
  { background: "#9c36b5", stroke: "#ffffff" },
  { background: "#f76707", stroke: "#ffffff" },
  { background: "#0c8599", stroke: "#ffffff" },
];

function readCode() {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get("code");
  if (fromUrl) {
    sessionStorage.setItem(CODE_KEY, fromUrl);
    params.delete("code");
    const query = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`,
    );
  }
  const stored = sessionStorage.getItem(CODE_KEY) || sessionStorage.getItem(LEGACY_CODE_KEY) || "";
  if (stored) sessionStorage.setItem(CODE_KEY, stored);
  return fromUrl || stored;
}

function readRoom() {
  const raw = new URLSearchParams(window.location.search).get("room") || DEFAULT_ROOM;
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : DEFAULT_ROOM;
}

function loadUser(): User {
  let id = localStorage.getItem(ID_KEY) || localStorage.getItem(LEGACY_ID_KEY);
  if (!id) {
    id = crypto.randomUUID();
  }
  // Migrate legacy keys once, then keep the Ownboard namespace.
  localStorage.setItem(ID_KEY, id);
  const name =
    localStorage.getItem(NAME_KEY) ||
    localStorage.getItem(LEGACY_NAME_KEY) ||
    `Guest ${id.slice(0, 4).toUpperCase()}`;
  localStorage.setItem(NAME_KEY, name);
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return { id, name, color: COLORS[hash % COLORS.length] };
}

const newRoomId = () => Math.random().toString(36).slice(2, 10);

const IS_IOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const IS_MAC =
  /Mac|iPhone|iPad|iPod/.test(navigator.platform) || /Mac OS X/.test(navigator.userAgent);
const IS_MOBILE = IS_IOS || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
const IS_STANDALONE =
  window.matchMedia("(display-mode: standalone)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

type LibraryFolder = { id: string; name: string; createdAt: number; sceneCount: number };
type LibraryScene = {
  roomId: string;
  name: string;
  folderId: string | null;
  createdAt: number;
  updatedAt: number;
  elementCount: number;
};

export default function App() {
  const [roomId, setRoomId] = useState(readRoom);
  // Paint the last-seen scene from the local cache instantly, then let the
  // server's init reconcile it (delta bookkeeping is seeded from the init).
  const [initialData] = useState(() =>
    loadCachedScene(readRoom())
      .then((cached) =>
        cached
          ? ({
              elements: cached.elements,
              files: cached.files,
              appState: {
                scrollX: cached.viewport?.scrollX ?? 0,
                scrollY: cached.viewport?.scrollY ?? 0,
                zoom: { value: cached.viewport?.zoom ?? 1 },
              },
            } as any)
          : null,
      )
      .catch(() => null),
  );
  const [excal, setExcal] = useState<ExcalidrawModule | null>(null);

  useEffect(() => {
    let alive = true;
    void import("@excalidraw/excalidraw")
      .then((module) => {
        if (alive) setExcal(() => module);
      })
      .catch(() => {
        // Chunk failed to load (e.g. mid-deploy): a reload fetches fresh
        // fingerprinted assets because the shell is never cached.
      });
    return () => {
      alive = false;
    };
  }, []);
  const [roomInput, setRoomInput] = useState(roomId);
  const [user, setUser] = useState(loadUser);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [users, setUsers] = useState<User[]>([]);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [viewSync, setViewSync] = useState(true);
  const [hoverDraw, setHoverDraw] = useState(() => {
    try {
      return localStorage.getItem("ownboard:hoverDraw") === "1";
    } catch {
      return false;
    }
  });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [code] = useState(readCode);

  const clientRef = useRef<CollabClient | null>(null);
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const fullHintShown = useRef(false);
  const roomIdRef = useRef(roomId);
  const [isPanning, setIsPanning] = useState(false);
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollX: number;
    scrollY: number;
    zoom: number;
  } | null>(null);
  const hoverStrokeRef = useRef<{
    id: string;
    lastX: number;
    lastY: number;
    lastTime: number;
  } | null>(null);
  const excalRef = useRef<ExcalidrawModule | null>(null);
  excalRef.current = excal;

  const [libraryOpen, setLibraryOpen] = useState(false);
  const [folders, setFolders] = useState<LibraryFolder[]>([]);
  const [scenes, setScenes] = useState<LibraryScene[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [folderFilter, setFolderFilter] = useState<string>("all"); // "all" | "unfiled" | folderId
  const [newFolderName, setNewFolderName] = useState("");
  const [newSceneName, setNewSceneName] = useState("");
  const [renamingSceneId, setRenamingSceneId] = useState<string | null>(null);
  const [renameSceneValue, setRenameSceneValue] = useState("");
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameFolderValue, setRenameFolderValue] = useState("");

  useEffect(() => {
    const client = new CollabClient(roomId, user, code, {
      onStatus: setStatus,
      onUsers: setUsers,
      onSaved: setSavedAt,
      onDeleted: (deletedId) => {
        setToast("That scene was deleted");
        setLibraryOpen(false);
        if (deletedId !== roomIdRef.current) return;
        apiRef.current?.resetScene();
        if (deletedId === "main") {
          clientRef.current?.rejoinCurrent();
          return;
        }
        const url = new URL(window.location.href);
        url.searchParams.set("room", "main");
        window.history.replaceState(null, "", url.toString());
        clientRef.current?.setRoom("main");
        setRoomId("main");
        setRoomInput("main");
        setSavedAt(null);
      },
    });
    clientRef.current = client;
    if (apiRef.current) client.attachApi(apiRef.current);
    client.connect();
    return () => {
      client.dispose();
      clientRef.current = null;
    };
    // The client is intentionally created once; room/user changes are pushed via effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    roomIdRef.current = roomId;
    clientRef.current?.setRoom(roomId);
  }, [roomId]);

  useEffect(() => {
    localStorage.setItem(NAME_KEY, user.name);
    clientRef.current?.setUser(user);
  }, [user]);

  useEffect(() => {
    clientRef.current?.setViewSync(viewSync);
  }, [viewSync]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
      window.setTimeout(() => apiRef.current?.refresh(), 150);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const handleApi = useCallback((api: ExcalidrawImperativeAPI) => {
    apiRef.current = api;
    clientRef.current?.attachApi(api);
  }, []);

  const handleChange = useCallback(() => {
    clientRef.current?.onSceneChange();
  }, []);

  const handlePointer = useCallback(
    (payload: { pointer: { x: number; y: number; tool: "pointer" | "laser" }; button: "up" | "down" }) => {
      clientRef.current?.onPointerUpdate(payload);
    },
    [],
  );

  const joinRoom = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      const id = /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : DEFAULT_ROOM;
      if (id === roomId) {
        setRoomInput(id);
        setToast("You're already in this room");
        return;
      }
      const url = new URL(window.location.href);
      url.searchParams.set("room", id);
      window.history.replaceState(null, "", url.toString());

      apiRef.current?.resetScene();
      clientRef.current?.setRoom(id);
      setRoomId(id);
      setRoomInput(id);
      setSavedAt(null);
      setToast(`Joined room “${id}”`);
    },
    [roomId],
  );

  const copyLink = useCallback(async () => {
    const url = new URL(window.location.href);
    url.searchParams.set("room", roomId);
    if (code) url.searchParams.set("code", code);
    try {
      await navigator.clipboard.writeText(url.toString());
      setToast("Link copied — open it on any device");
    } catch {
      window.prompt("Copy this link:", url.toString());
    }
  }, [roomId, code]);

  const toggleViewSync = useCallback(() => {
    const next = !viewSync;
    setViewSync(next);
    setToast(
      next ? "View sync on — pan and zoom are shared" : "View sync off — navigate independently",
    );
  }, [viewSync]);

  const closeMainMenu = useCallback(() => {
    if (document.querySelector(".dropdown-menu")) {
      document
        .querySelector<HTMLButtonElement>('[data-testid="main-menu-trigger"]')
        ?.click();
    }
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        // Already exited (e.g. Esc) — the listener keeps the label honest.
      }
      return;
    }

    if (IS_MOBILE) {
      // The canvas already fills the screen, and handing a phone to the
      // browser fullscreen API can rotate it. Just point at the real fix.
      if (!IS_STANDALONE && !fullHintShown.current) {
        fullHintShown.current = true;
        setToast(
          IS_IOS
            ? "Tip: Share → Add to Home Screen for a chrome-free canvas"
            : "Canvas maximized — add to Home Screen for a chrome-free app",
        );
      }
      return;
    }

    try {
      const el = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void>;
      };
      if (el.requestFullscreen) {
        await el.requestFullscreen();
      } else if (el.webkitRequestFullscreen) {
        await el.webkitRequestFullscreen();
      } else {
        setToast("Fullscreen isn't available in this browser");
      }
    } catch {
      setToast("Fullscreen isn't available in this browser");
    }
    window.setTimeout(() => apiRef.current?.refresh(), 150);
  }, []);

  // --- Right-drag to pan (instead of Excalidraw's context-menu popup) -----
  // Keep native copy/paste menus usable in text fields (matches index.html).
  const isEditableTarget = (target: EventTarget | null) =>
    target instanceof Element &&
    target.closest("input, textarea, [contenteditable='true'], [contenteditable='']") !== null;

  // Cover canvases AND any overlay inside the editor (SVG layer, wrappers),
  // so a press that misses the canvas element still cannot open a menu.
  const isCanvasTarget = (target: EventTarget | null) =>
    target instanceof Element &&
    !isEditableTarget(target) &&
    (target.closest("canvas") !== null ||
      target.closest(".excalidraw") !== null ||
      target.closest(".excalidraw__canvas-wrapper") !== null);

  const mainRef = useRef<HTMLElement | null>(null);

  // Suppress EVERY right-click menu on the canvas — Excalidraw's own popup
  // and the browser's native one ("Save Image As…" on <canvas>). Safari/WebKit
  // only reliably honors prevention at window capture or directly on the
  // canvas element, so layer all three: window capture, container capture,
  // and per-canvas listeners (attached via MutationObserver as Excalidraw
  // creates its canvas elements). Pointer pan is unaffected: preventing
  // pointerdown's default doesn't stop our React handler at the root.
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (isCanvasTarget(event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 2 && isCanvasTarget(event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.button === 2 && isCanvasTarget(event.target)) {
        event.preventDefault();
      }
    };

    window.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);

    const element = mainRef.current;
    element?.addEventListener("contextmenu", onContextMenu, true);
    element?.addEventListener("mousedown", onMouseDown, true);

    const attachToCanvases = () => {
      document.querySelectorAll<HTMLCanvasElement>("canvas.excalidraw__canvas").forEach((canvas) => {
        canvas.addEventListener("contextmenu", onContextMenu, true);
        canvas.addEventListener("mousedown", onMouseDown, true);
        canvas.addEventListener("pointerdown", onPointerDown, true);
        // Belt-and-braces inline handler; WebKit honors this most reliably.
        canvas.oncontextmenu = () => false;
      });
    };
    attachToCanvases();
    const observer = new MutationObserver(attachToCanvases);
    if (element) observer.observe(element, { childList: true, subtree: true });

    return () => {
      window.removeEventListener("contextmenu", onContextMenu, true);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      element?.removeEventListener("contextmenu", onContextMenu, true);
      element?.removeEventListener("mousedown", onMouseDown, true);
      document.querySelectorAll<HTMLCanvasElement>("canvas.excalidraw__canvas").forEach((canvas) => {
        canvas.removeEventListener("contextmenu", onContextMenu, true);
        canvas.removeEventListener("mousedown", onMouseDown, true);
        canvas.removeEventListener("pointerdown", onPointerDown, true);
      });
      observer.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCanvasPointerDownCapture = (event: ReactPointerEvent<HTMLElement>) => {
    const menuGesture = event.button === 2 || (IS_MAC && event.ctrlKey && event.button === 0);
    if (!menuGesture || !isCanvasTarget(event.target) || !apiRef.current) return;
    // Capture phase: keep Excalidraw (and its context menu) out of this press.
    event.preventDefault();
    event.stopPropagation();
    const state = apiRef.current.getAppState();
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollX: state.scrollX,
      scrollY: state.scrollY,
      zoom: state.zoom?.value ?? 1,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // capture is best-effort
    }
    setIsPanning(true);
  };

  const handleRightPanMove = (event: ReactPointerEvent<HTMLElement>) => {
    const pan = panRef.current;
    if (!pan || event.pointerId !== pan.pointerId || !apiRef.current) return;
    apiRef.current.updateScene({
      appState: {
        scrollX: pan.scrollX + (event.clientX - pan.startX) / pan.zoom,
        scrollY: pan.scrollY + (event.clientY - pan.startY) / pan.zoom,
        zoom: { value: pan.zoom as never },
      },
      captureUpdate: "never" as never,
    });
  };

  const endCanvasPan = (event: ReactPointerEvent<HTMLElement>) => {
    if (!panRef.current || event.pointerId !== panRef.current.pointerId) return;
    panRef.current = null;
    setIsPanning(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // already released
    }
  };

  // --- Hover draw: glide on a trackpad/mouse (no click) to draw ------------
  // Browsers can't distinguish finger-glide contact from ordinary mouse
  // hover, so this is a toggle: while on (and the freedraw tool is active),
  // unpressed pointer movement over the canvas extends a freehand stroke.
  // Any real press, leaving the canvas, Esc, or toggling off ends the stroke
  // as a single undoable step.

  const endHoverStroke = useCallback(() => {
    const stroke = hoverStrokeRef.current;
    hoverStrokeRef.current = null;
    const api = apiRef.current;
    const runtime = excalRef.current;
    if (!stroke || !api) return;
    const elements = api.getSceneElementsIncludingDeleted();
    if (!elements.some((element) => element.id === stroke.id)) return;
    api.updateScene({
      elements: elements.map((element) =>
        element.id === stroke.id
          ? {
              ...element,
              version: element.version + 1,
              versionNonce: Math.floor(Math.random() * 2147483647),
              updated: Date.now(),
            }
          : element,
      ) as never,
      captureUpdate: (runtime?.CaptureUpdateAction.IMMEDIATELY ?? "immediately") as never,
    });
  }, []);

  const handleHoverDrawMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!hoverDraw || event.pointerType === "touch") return;
    const api = apiRef.current;
    const runtime = excalRef.current;
    if (!api || !runtime) return;

    if (
      event.buttons !== 0 ||
      !isCanvasTarget(event.target) ||
      api.getAppState().activeTool.type !== "freedraw"
    ) {
      endHoverStroke();
      return;
    }

    const scenePoint = runtime.viewportCoordsToSceneCoords(
      { clientX: event.clientX, clientY: event.clientY },
      api.getAppState(),
    );

    if (!hoverStrokeRef.current) {
      try {
        const appState = api.getAppState() as any;
        // NOTE: convertToExcalidrawElements expects a COMPLETE freedraw
        // element; a partial skeleton yields a hollow element (no version,
        // no stroke color). Build a full one, then normalize via restore.
        const template = {
          id: crypto.randomUUID(),
          type: "freedraw",
          x: scenePoint.x,
          y: scenePoint.y,
          width: 1,
          height: 1,
          angle: 0,
          strokeColor: appState.currentItemStrokeColor || "#1b1b1f",
          backgroundColor: appState.currentItemBackgroundColor || "transparent",
          fillStyle: appState.currentItemFillStyle || "solid",
          strokeWidth: appState.currentItemStrokeWidth || 2,
          strokeStyle: appState.currentItemStrokeStyle || "solid",
          roughness: appState.currentItemRoughness ?? 1,
          opacity: appState.currentItemOpacity ?? 100,
          groupIds: [],
          frameId: null,
          roundness: null,
          seed: Math.floor(Math.random() * 2147483647),
          version: 1,
          versionNonce: Math.floor(Math.random() * 2147483647),
          isDeleted: false,
          boundElements: null,
          updated: Date.now(),
          link: null,
          locked: false,
          points: [
            [0, 0],
            [0.1, 0.1],
          ],
          pressures: [0.5, 0.5],
          simulatePressure: true,
          lastCommittedPoint: null,
        };
        const [created] = runtime.restoreElements(
          [template] as any,
          api.getSceneElementsIncludingDeleted(),
        ) as any[];
        if (!created) return;
        hoverStrokeRef.current = {
          id: created.id,
          lastX: scenePoint.x,
          lastY: scenePoint.y,
          lastTime: performance.now(),
        };
        api.updateScene({
          elements: [...api.getSceneElementsIncludingDeleted(), created] as never,
          captureUpdate: (runtime.CaptureUpdateAction.EVENTUALLY ?? "eventually") as never,
        });
      } catch (error) {
        console.error("[hover] stroke creation failed:", error);
        hoverStrokeRef.current = null;
      }
      return;
    }

    const stroke = hoverStrokeRef.current;
    const dist = Math.hypot(scenePoint.x - stroke.lastX, scenePoint.y - stroke.lastY);
    if (dist < 1.5) return;
    const now = performance.now();
    const pressure = Math.min(0.65, Math.max(0.15, 0.65 - (dist / Math.max(1, now - stroke.lastTime)) * 0.05));

    const elements = api.getSceneElementsIncludingDeleted();
    const current = elements.find((element) => element.id === stroke.id) as any;
    if (!current || current.isDeleted) {
      hoverStrokeRef.current = null;
      return;
    }
    const rawPoints = [...current.points, [scenePoint.x - current.x, scenePoint.y - current.y]];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of rawPoints as Array<[number, number]>) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const points = rawPoints.map(
      ([px, py]) => [px - minX, py - minY] as [number, number],
    );
    const updated = {
      ...current,
      x: current.x + minX,
      y: current.y + minY,
      width: maxX - minX || 1,
      height: maxY - minY || 1,
      points,
      pressures: [...(current.pressures || []), pressure],
      version: current.version + 1,
      versionNonce: Math.floor(Math.random() * 2147483647),
      updated: Date.now(),
    };
    api.updateScene({
      elements: elements.map((element) =>
        element.id === stroke.id ? updated : element,
      ) as never,
      captureUpdate: (runtime.CaptureUpdateAction.EVENTUALLY ?? "eventually") as never,
    });
    stroke.lastX = scenePoint.x;
    stroke.lastY = scenePoint.y;
    stroke.lastTime = now;
  };

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    handleRightPanMove(event);
    handleHoverDrawMove(event);
  };

  const toggleHoverDraw = () => {
    const next = !hoverDraw;
    setHoverDraw(next);
    try {
      localStorage.setItem("ownboard:hoverDraw", next ? "1" : "0");
    } catch {
      // storage unavailable
    }
    if (next) {
      apiRef.current?.setActiveTool({ type: "freedraw" });
      setToast("Hover draw on — glide on the pad to draw, click to stop the stroke");
    } else {
      endHoverStroke();
      setToast("Hover draw off");
    }
  };

  useEffect(() => {
    if (!hoverDraw) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") endHoverStroke();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hoverDraw, endHoverStroke]);

  // --- Scene library (unlimited scenes & folders, saved on this server) ---

  const fetchLibrary = useCallback(async () => {
    setLibraryLoading(true);
    try {
      const response = await fetch("/api/library");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      setFolders(data.folders || []);
      setScenes(data.scenes || []);
    } catch {
      setToast("Couldn't load your scenes");
    } finally {
      setLibraryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (libraryOpen) void fetchLibrary();
  }, [libraryOpen, fetchLibrary]);

  const libraryRequest = useCallback(
    async (method: string, path: string, body?: unknown): Promise<any> => {
      const response = await fetch(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      return data;
    },
    [],
  );

  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name) return;
    try {
      await libraryRequest("POST", "/api/folders", { name });
      setNewFolderName("");
      await fetchLibrary();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Couldn't create folder");
    }
  };

  const saveFolderRename = async (id: string) => {
    if (renamingFolderId !== id) return;
    const name = renameFolderValue.trim();
    setRenamingFolderId(null);
    if (!name) return;
    try {
      await libraryRequest("PATCH", `/api/folders/${id}`, { name });
      await fetchLibrary();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Couldn't rename folder");
    }
  };

  const handleDeleteFolder = async (folder: LibraryFolder) => {
    if (!window.confirm(`Delete folder "${folder.name}"? Its scenes become unfiled.`)) return;
    try {
      await libraryRequest("DELETE", `/api/folders/${folder.id}`);
      if (folderFilter === folder.id) setFolderFilter("all");
      await fetchLibrary();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Couldn't delete folder");
    }
  };

  const handleCreateScene = async () => {
    try {
      const scene = await libraryRequest("POST", "/api/scenes", {
        name: newSceneName.trim() || undefined,
        folderId:
          folderFilter !== "all" && folderFilter !== "unfiled" ? folderFilter : null,
      });
      setNewSceneName("");
      setLibraryOpen(false);
      joinRoom(scene.roomId);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Couldn't create scene");
    }
  };

  const saveSceneRename = async (id: string) => {
    if (renamingSceneId !== id) return;
    const name = renameSceneValue.trim();
    setRenamingSceneId(null);
    if (!name) return;
    try {
      await libraryRequest("PATCH", `/api/scenes/${id}`, { name });
      await fetchLibrary();
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Couldn't rename scene");
    }
  };

  const handleMoveScene = async (id: string, folderId: string | null) => {
    try {
      const updated = await libraryRequest("PATCH", `/api/scenes/${id}`, { folderId });
      setScenes((current) =>
        current.map((scene) => (scene.roomId === id ? { ...scene, ...updated } : scene)),
      );
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Couldn't move scene");
      await fetchLibrary();
    }
  };

  const handleDeleteScene = async (scene: LibraryScene) => {
    if (
      !window.confirm(
        `Delete scene "${scene.name}"? This permanently removes it from the server.`,
      )
    ) {
      return;
    }
    try {
      await libraryRequest("DELETE", `/api/scenes/${scene.roomId}`);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Couldn't delete scene");
      await fetchLibrary();
    }
    // If it was the open scene, the server's "deleted" event redirects us.
    await fetchLibrary();
  };

  const visibleScenes = scenes
    .filter((scene) => {
      if (folderFilter === "all") return true;
      if (folderFilter === "unfiled") return !scene.folderId;
      return scene.folderId === folderFilter;
    })
    // Keep the scene you are working in at the top of the dashboard.
    .sort((a, b) => Number(b.roomId === roomId) - Number(a.roomId === roomId));
  const unfiledCount = scenes.filter((scene) => !scene.folderId).length;

  const statusLabel =
    status === "live" ? "Live" : status === "connecting" ? "Connecting" : "Offline";

  return (
    <div className={`app ${isPanning ? "panning" : ""}`}>
      <main
        ref={mainRef}
        className="canvas"
        onPointerDownCapture={handleCanvasPointerDownCapture}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={endCanvasPan}
        onPointerCancel={endCanvasPan}
        onPointerLeave={endHoverStroke}
      >
        {excal ? (
          <excal.Excalidraw
            initialData={initialData}
            excalidrawAPI={handleApi}
            onChange={handleChange}
            onPointerUpdate={handlePointer}
            isCollaborating={status === "live"}
          >
          <excal.MainMenu>
            <excal.MainMenu.ItemCustom>
              <div className="menu-brand-row">
                <span className="menu-brand-mark">O</span>
                <span className="menu-brand-text">
                  <strong>Ownboard</strong>
                  <small>self-hosted canvas</small>
                </span>
              </div>
            </excal.MainMenu.ItemCustom>

            <excal.MainMenu.ItemCustom>
              <div className="menu-status-row">
                <span className={`dot ${status}`} />
                <span>
                  {statusLabel} · {users.length} device{users.length === 1 ? "" : "s"}
                </span>
                {savedAt && (
                  <span className="menu-saved">
                    Saved {new Date(savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </span>
                )}
              </div>
            </excal.MainMenu.ItemCustom>

            <excal.MainMenu.ItemCustom>
              <div className="menu-field-row">
                <label className="menu-label" htmlFor="menu-room-input">
                  Room
                </label>
                <input
                  id="menu-room-input"
                  className="menu-input menu-input-room"
                  value={roomInput}
                  spellCheck={false}
                  maxLength={64}
                  onChange={(event) => setRoomInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      joinRoom(roomInput);
                      closeMainMenu();
                    }
                  }}
                />
                <button
                  type="button"
                  className="menu-mini-btn"
                  onClick={() => {
                    joinRoom(roomInput);
                    closeMainMenu();
                  }}
                >
                  Join
                </button>
                <button
                  type="button"
                  className="menu-mini-btn"
                  title="Create a new room"
                  aria-label="Create a new room"
                  onClick={() => {
                    joinRoom(newRoomId());
                    closeMainMenu();
                  }}
                >
                  ＋
                </button>
              </div>
            </excal.MainMenu.ItemCustom>

            <excal.MainMenu.ItemCustom>
              <div className="menu-field-row">
                <label className="menu-label" htmlFor="menu-name-input">
                  Name
                </label>
                <input
                  id="menu-name-input"
                  className="menu-input"
                  value={user.name}
                  maxLength={32}
                  aria-label="Your name on other devices"
                  onChange={(event) => setUser({ ...user, name: event.target.value })}
                />
              </div>
            </excal.MainMenu.ItemCustom>

            <excal.MainMenu.Item className="menu-sync-view" onSelect={toggleViewSync}>
              Sync view: {viewSync ? "On" : "Off"}
            </excal.MainMenu.Item>

            <excal.MainMenu.Item className="menu-hover-draw" onSelect={toggleHoverDraw}>
              Hover draw: {hoverDraw ? "On" : "Off"}
            </excal.MainMenu.Item>

            <excal.MainMenu.Item className="menu-fullscreen" onSelect={toggleFullscreen}>
              {isFullscreen ? "Exit full screen" : "Full screen"}
            </excal.MainMenu.Item>

            <excal.MainMenu.Item className="menu-share" onSelect={copyLink}>
              Share room link
            </excal.MainMenu.Item>

            <excal.MainMenu.Item className="menu-library" onSelect={() => setLibraryOpen(true)}>
              Scenes &amp; folders
            </excal.MainMenu.Item>

            <excal.MainMenu.Separator />

            <excal.MainMenu.DefaultItems.LoadScene />
            <excal.MainMenu.DefaultItems.Export />
            <excal.MainMenu.DefaultItems.SaveToActiveFile />
            <excal.MainMenu.DefaultItems.SaveAsImage />
            <excal.MainMenu.DefaultItems.SearchMenu />
            <excal.MainMenu.DefaultItems.Help />
            <excal.MainMenu.DefaultItems.ClearCanvas />
            <excal.MainMenu.DefaultItems.ToggleTheme />
            <excal.MainMenu.DefaultItems.ChangeCanvasBackground />
          </excal.MainMenu>
          </excal.Excalidraw>
        ) : (
          <div className="editor-loading" role="status">
            <div className="editor-loading-mark">O</div>
            <p>Loading Ownboard…</p>
          </div>
        )}
      </main>

      {libraryOpen && (
        <div className="library-overlay">
          <div className="library-panel" role="dialog" aria-modal="true" aria-label="Scenes and folders">
            <div className="library-header">
              <h2>Scenes &amp; folders</h2>
              <button
                type="button"
                className="library-close"
                aria-label="Close scenes"
                onClick={() => setLibraryOpen(false)}
              >
                ✕
              </button>
            </div>

            <div className="library-body">
              <aside className="library-folders">
                <button
                  type="button"
                  className={`library-folder-btn ${folderFilter === "all" ? "active" : ""}`}
                  onClick={() => setFolderFilter("all")}
                >
                  All scenes <span>{scenes.length}</span>
                </button>
                <button
                  type="button"
                  className={`library-folder-btn ${folderFilter === "unfiled" ? "active" : ""}`}
                  onClick={() => setFolderFilter("unfiled")}
                >
                  Unfiled <span>{unfiledCount}</span>
                </button>

                {folders.map((folder) =>
                  renamingFolderId === folder.id ? (
                    <input
                      key={folder.id}
                      className="library-rename-input"
                      autoFocus
                      value={renameFolderValue}
                      aria-label={`Rename folder ${folder.name}`}
                      onChange={(event) => setRenameFolderValue(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void saveFolderRename(folder.id);
                        if (event.key === "Escape") setRenamingFolderId(null);
                      }}
                      onBlur={() => void saveFolderRename(folder.id)}
                    />
                  ) : (
                    <div className="library-folder-row" key={folder.id}>
                      <button
                        type="button"
                        className={`library-folder-btn ${folderFilter === folder.id ? "active" : ""}`}
                        onClick={() => setFolderFilter(folder.id)}
                      >
                        {folder.name} <span>{folder.sceneCount}</span>
                      </button>
                      <button
                        type="button"
                        className="library-icon-btn"
                        aria-label={`Rename folder ${folder.name}`}
                        title="Rename folder"
                        onClick={() => {
                          setRenamingFolderId(folder.id);
                          setRenameFolderValue(folder.name);
                        }}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="library-icon-btn"
                        aria-label={`Delete folder ${folder.name}`}
                        title="Delete folder"
                        onClick={() => void handleDeleteFolder(folder)}
                      >
                        🗑
                      </button>
                    </div>
                  ),
                )}

                <div className="library-new-row">
                  <input
                    id="library-new-folder"
                    className="library-input"
                    placeholder="New folder name"
                    value={newFolderName}
                    maxLength={80}
                    onChange={(event) => setNewFolderName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void handleCreateFolder();
                    }}
                  />
                  <button type="button" className="library-add-btn" onClick={() => void handleCreateFolder()}>
                    Add folder
                  </button>
                </div>
              </aside>

              <section className="library-scenes">
                <div className="library-new-row">
                  <input
                    id="library-new-scene"
                    className="library-input"
                    placeholder="New scene name"
                    value={newSceneName}
                    maxLength={80}
                    onChange={(event) => setNewSceneName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void handleCreateScene();
                    }}
                  />
                  <button
                    type="button"
                    id="library-create-scene"
                    className="library-add-btn primary"
                    onClick={() => void handleCreateScene()}
                  >
                    New scene
                  </button>
                </div>

                {libraryLoading ? (
                  <p className="library-muted">Loading scenes…</p>
                ) : visibleScenes.length === 0 ? (
                  <p className="library-muted">No scenes here yet — create one above.</p>
                ) : (
                  <ul className="library-list">
                    {visibleScenes.map((scene) => (
                      <li className="library-row" key={scene.roomId}>
                        {renamingSceneId === scene.roomId ? (
                          <input
                            className="library-rename-input library-scene-name-input"
                            autoFocus
                            value={renameSceneValue}
                            aria-label={`Rename scene ${scene.name}`}
                            onChange={(event) => setRenameSceneValue(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") void saveSceneRename(scene.roomId);
                              if (event.key === "Escape") setRenamingSceneId(null);
                            }}
                            onBlur={() => void saveSceneRename(scene.roomId)}
                          />
                        ) : (
                          <span className="library-scene-name" title={scene.roomId}>
                            {scene.name}
                          </span>
                        )}
                        <span className="library-meta">
                          {scene.elementCount} elements
                          {scene.updatedAt
                            ? ` · ${new Date(scene.updatedAt).toLocaleDateString()}`
                            : " · not drawn yet"}
                        </span>
                        {scene.roomId === roomId && <span className="library-current">Open now</span>}
                        <select
                          className="library-move-select"
                          aria-label={`Move ${scene.name} to folder`}
                          value={scene.folderId ?? ""}
                          onChange={(event) =>
                            void handleMoveScene(scene.roomId, event.target.value || null)
                          }
                        >
                          <option value="">Unfiled</option>
                          {folders.map((folder) => (
                            <option key={folder.id} value={folder.id}>
                              {folder.name}
                            </option>
                          ))}
                        </select>
                        {scene.roomId !== roomId && (
                          <button
                            type="button"
                            className="library-open-btn"
                            onClick={() => {
                              setLibraryOpen(false);
                              joinRoom(scene.roomId);
                            }}
                          >
                            Open
                          </button>
                        )}
                        <button
                          type="button"
                          className="library-icon-btn"
                          aria-label={`Rename scene ${scene.name}`}
                          title="Rename scene"
                          onClick={() => {
                            setRenamingSceneId(scene.roomId);
                            setRenameSceneValue(scene.name);
                          }}
                        >
                          ✎
                        </button>
                        <button
                          type="button"
                          className="library-icon-btn"
                          aria-label={`Delete scene ${scene.name}`}
                          title={
                            scene.roomId === "main"
                              ? "The default scene cannot be deleted"
                              : "Delete scene"
                          }
                          disabled={scene.roomId === "main"}
                          onClick={() => void handleDeleteScene(scene)}
                        >
                          🗑
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
