import { decode as msgpackDecode, encode as msgpackEncode } from "@msgpack/msgpack";
import { saveCachedScene } from "./sceneCache";

// Excalidraw's runtime helpers are loaded lazily (same chunk as the editor
// UI) so the app shell can paint before the editor bundle arrives. The
// capture-update action for remote applies is the literal "never".
type ExcalidrawUtils = {
  reconcileElements: (...args: any[]) => any[];
  restoreElements: (...args: any[]) => any[];
};
let excalidrawUtilsPromise: Promise<ExcalidrawUtils> | null = null;
function loadExcalidrawUtils(): Promise<ExcalidrawUtils> {
  excalidrawUtilsPromise ??= import("@excalidraw/excalidraw").then((module) => ({
    reconcileElements: module.reconcileElements as ExcalidrawUtils["reconcileElements"],
    restoreElements: module.restoreElements as ExcalidrawUtils["restoreElements"],
  }));
  return excalidrawUtilsPromise;
}
const NEVER_CAPTURE = "never" as never;
import type {
  AppState,
  BinaryFiles,
  Collaborator,
  ExcalidrawImperativeAPI,
  SocketId,
} from "@excalidraw/excalidraw/types";

export type User = {
  id: string;
  name: string;
  color: { background: string; stroke: string };
};

export type ConnectionStatus = "connecting" | "live" | "offline";

type CursorState = {
  pointer: { x: number; y: number; tool: "pointer" | "laser" };
  button: "up" | "down";
  selectedElementIds: Readonly<Record<string, true>>;
};

type Viewport = { scrollX: number; scrollY: number; zoom: number };

type ServerMessage =
  | {
      type: "init";
      roomId: string;
      elements: any[];
      files: BinaryFiles;
      viewport: Viewport | null;
      users: User[];
      savedAt: number;
      deleted?: boolean;
    }
  | { type: "deleted"; roomId: string }
  | {
      type: "scene";
      elements: any[];
      files: BinaryFiles;
      pointsAppends?: any[];
      from: string;
      at: number;
    }
  | ({ type: "cursor"; userId: string } & CursorState)
  | { type: "presence"; users: User[] }
  | ({ type: "viewport"; userId: string } & Viewport)
  | { type: "ack"; roomId: string; at: number }
  | { type: "saved"; roomId: string; at: number };

export type CollabCallbacks = {
  onStatus: (status: ConnectionStatus) => void;
  onUsers: (users: User[]) => void;
  onSaved: (at: number) => void;
  onDeleted: (roomId: string) => void;
};

const FULL_RESYNC_MS = 20_000; // safety net, same cadence as excalidraw.com

const elementSig = (element: any) => `${element.version}:${element.versionNonce}`;

/** Keep whichever copy wins under Excalidraw's conflict rules. */
function pickWinner(a: any, b: any): any {
  if (!a) return b;
  if (!b) return a;
  if (a.version !== b.version) return a.version > b.version ? a : b;
  return a.versionNonce <= b.versionNonce ? a : b;
}

/** True when `next` starts with every entry of `prev` (same references/values). */
function isPrefix(prev: any[], next: any[]): boolean {
  if (prev.length > next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

type PendingRemote = {
  elementsById: Map<string, any>;
  files: BinaryFiles;
  pointsAppends: any[];
  initial: boolean;
  viewport: Viewport | null;
};

/**
 * WebSocket transport + Excalidraw scene reconciliation.
 *
 * Mirrors excalidraw.com's own collaboration design:
 *  - only elements whose version/nonce changed are sent (delta sync), with a
 *    full resync every 20s as a safety net — never the whole scene per frame
 *  - freehand strokes send only newly appended points per frame
 *  - image files are sent once per id, never re-sent with every update
 *  - sends and applies are coalesced to one pass per animation frame
 *  - element.version / versionNonce decide conflicts (last writer wins)
 *  - deleted elements are kept as tombstones so deletions propagate
 *  - remote scenes are applied with CaptureUpdateAction.NEVER (no undo pollution)
 */
export class CollabClient {
  private ws: WebSocket | null = null;
  private api: ExcalidrawImperativeAPI | null = null;
  private roomId: string;
  private user: User;
  private readonly code: string;
  private readonly callbacks: CollabCallbacks;

  private ready = false;
  private destroyed = false;
  private manualClose = false;
  private retry = 0;
  private retryTimer: number | null = null;

  // Delta-sync bookkeeping: what the server already has.
  private syncedVersions = new Map<string, string>();
  private sentFiles = new Set<string>();
  // Last-sent points per freehand stroke, for append-only deltas.
  private sentPoints = new Map<string, { points: any[]; pressures: any[] }>();
  private fullResyncTimer: number | null = null;
  private lastSavedMinute = -1;
  private cacheTimer: number | null = null;
  private pendingCache: {
    roomId: string;
    elements: any[];
    files: BinaryFiles;
    viewport: Viewport;
  } | null = null;

  // One coalesced frame pipeline for sends, remote applies, cursors, viewport.
  private frameId: number | null = null;
  private frameFallbackTimer: number | null = null;
  private sendDirty = false;
  private collabDirty = false;
  private viewportDirty = false;
  private pendingRemote: PendingRemote | null = null;

  private lastCursorAt = 0;

  private viewSync = true;
  private lastRemoteViewport: Viewport | null = null;
  private lastViewport: Viewport | null = null;
  private lastViewportSentAt = 0;
  private applyingViewportUntil = 0;
  private viewportSendTimer: number | null = null;
  private viewportGuardTimer: number | null = null;

  private users: User[] = [];
  private cursors = new Map<string, CursorState>();

  constructor(roomId: string, user: User, code: string, callbacks: CollabCallbacks) {
    this.roomId = roomId;
    this.user = user;
    this.code = code;
    this.callbacks = callbacks;
  }

  attachApi(api: ExcalidrawImperativeAPI) {
    this.api = api;
    this.rebuildCollaborators();
    // The init may have arrived before the lazy editor chunk loaded; retry
    // applying it now that the API exists (otherwise `ready` never flips).
    if (this.pendingRemote) this.scheduleFrame();
  }

  connect() {
    if (this.destroyed || this.ws) return;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = new URL(`${protocol}//${window.location.host}/ws`);
    if (this.code) url.searchParams.set("code", this.code);

    this.callbacks.onStatus("connecting");
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      this.send({ type: "join", roomId: this.roomId, user: this.user });
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let msg: ServerMessage;
      try {
        msg =
          typeof event.data === "string"
            ? JSON.parse(event.data)
            : (msgpackDecode(new Uint8Array(event.data as ArrayBuffer)) as ServerMessage);
      } catch {
        return;
      }
      this.handleMessage(msg);
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      // Stop marking local edits as synced while offline; they are re-merged
      // from Excalidraw's live scene when the socket comes back.
      this.ready = false;
      this.sentPoints.clear();
      this.callbacks.onStatus("offline");
      if (!this.destroyed && !this.manualClose) this.scheduleReconnect();
      this.manualClose = false;
    };

    ws.onerror = () => ws.close();
  }

  dispose() {
    this.destroyed = true;
    this.clearTimers();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
    }
  }

  setRoom(roomId: string) {
    if (roomId === this.roomId) return;
    this.roomId = roomId;
    this.ready = false;
    this.users = [];
    this.cursors.clear();
    this.syncedVersions.clear();
    this.sentFiles.clear();
    this.sentPoints.clear();
    this.pendingRemote = null;
    this.sendDirty = false;
    this.collabDirty = false;
    this.viewportDirty = false;
    this.lastRemoteViewport = null;
    this.lastViewport = null;
    this.rebuildCollaborators();
    this.reconnectNow();
  }

  /**
   * Keep every device on the same pan/zoom. On by default: scrolling or
   * pinching on the phone moves the laptop view too (and vice versa).
   */
  setViewSync(sync: boolean) {
    this.viewSync = sync;
    if (sync) {
      if (this.lastRemoteViewport) this.applyViewport(this.lastRemoteViewport);
      else this.maybeSendViewport(true);
    }
  }

  setUser(user: User) {
    this.user = user;
    this.send({ type: "user", user });
    this.rebuildCollaborators();
  }

  /** Re-join the current room from scratch (used after a deletion redirect). */
  rejoinCurrent() {
    this.ready = false;
    this.pendingRemote = null;
    this.sendDirty = false;
    this.reconnectNow();
  }

  /** Called from Excalidraw's onChange. One coalesced flush per frame. */
  onSceneChange() {
    if (!this.ready || !this.api) return;
    this.maybeSendViewport();
    this.sendDirty = true;
    this.scheduleFrame();
  }

  /** Called from Excalidraw's onPointerUpdate. ~30 fps server-side as well. */
  onPointerUpdate(payload: {
    pointer: { x: number; y: number; tool: "pointer" | "laser" };
    button: "up" | "down";
  }) {
    const now = Date.now();
    if (now - this.lastCursorAt < 30) return;
    this.lastCursorAt = now;
    this.send({
      type: "cursor",
      pointer: payload.pointer,
      button: payload.button,
      selectedElementIds: this.api?.getAppState().selectedElementIds ?? {},
    });
  }

  private send(message: unknown): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      // Binary (MessagePack) on the wire: smaller and faster to parse than
      // JSON for element payloads. The server replies in the same encoding.
      this.ws.send(msgpackEncode(message));
      return true;
    } catch {
      return false;
    }
  }

  private reconnectNow() {
    const old = this.ws;
    this.ws = null;
    this.manualClose = true;
    old?.close();
    this.retry = 0;
    this.connect();
  }

  private scheduleReconnect() {
    if (this.destroyed || this.retryTimer !== null) return;
    this.retry += 1;
    const delay = Math.min(1000 * 2 ** Math.min(this.retry - 1, 4), 10_000);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimers() {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    if (this.viewportSendTimer !== null) window.clearTimeout(this.viewportSendTimer);
    if (this.viewportGuardTimer !== null) window.clearTimeout(this.viewportGuardTimer);
    if (this.fullResyncTimer !== null) window.clearTimeout(this.fullResyncTimer);
    if (this.cacheTimer !== null) window.clearTimeout(this.cacheTimer);
    if (this.frameFallbackTimer !== null) window.clearTimeout(this.frameFallbackTimer);
    if (this.frameId !== null) window.cancelAnimationFrame(this.frameId);
    this.retryTimer = null;
    this.viewportSendTimer = null;
    this.viewportGuardTimer = null;
    this.fullResyncTimer = null;
    this.frameFallbackTimer = null;
    this.frameId = null;
  }

  private noteSaved(at: number) {
    // The header shows minutes only; don't re-render React on every ack.
    const minute = Math.floor(at / 60000);
    if (minute === this.lastSavedMinute) return;
    this.lastSavedMinute = minute;
    this.callbacks.onSaved(at);
  }

  private scheduleFrame() {
    if (this.destroyed || this.frameId !== null) return;
    const run = () => {
      if (this.frameId === null) return;
      this.frameId = null;
      if (this.frameFallbackTimer !== null) {
        window.clearTimeout(this.frameFallbackTimer);
        this.frameFallbackTimer = null;
      }
      void this.runFrame();
    };
    this.frameId = window.requestAnimationFrame(run);
    // requestAnimationFrame pauses in hidden tabs; a timer guarantees progress.
    this.frameFallbackTimer = window.setTimeout(run, 60);
  }

  private frameRunning = false;
  private frameAgain = false;

  private async runFrame() {
    if (this.destroyed) return;
    if (this.frameRunning) {
      this.frameAgain = true;
      return;
    }
    this.frameRunning = true;
    try {
      do {
        this.frameAgain = false;
        await this.runFrameOnce();
      } while (this.frameAgain && !this.destroyed);
    } catch (error) {
      console.error("[collab] frame failed:", error);
    } finally {
      this.frameRunning = false;
    }
  }

  private async runFrameOnce() {
    if (this.destroyed) return;

    // 1) Apply coalesced remote scene first, so the send below sees the
    //    post-merge scene and never echoes a winning remote copy back.
    //    If the editor API isn't attached yet (lazy chunk still loading),
    //    leave the pending scene queued — attachApi reschedules the frame.
    if (this.pendingRemote && this.api) {
      const pending = this.pendingRemote;
      this.pendingRemote = null;
      let viewport: Viewport | null = null;
      if (pending.initial) {
        viewport = pending.viewport;
      } else if (this.viewportDirty && this.viewSync) {
        viewport = this.lastRemoteViewport;
      }
      this.viewportDirty = false;
      await this.applyRemote(
        [...pending.elementsById.values()],
        pending.files,
        pending.initial,
        viewport,
        pending.pointsAppends,
      );
    } else if (this.viewportDirty) {
      this.viewportDirty = false;
      if (this.viewSync && this.lastRemoteViewport) this.applyViewport(this.lastRemoteViewport);
    }

    // 2) Remote cursors/presence: at most one collaborators update per frame.
    if (this.collabDirty) {
      this.collabDirty = false;
      this.rebuildCollaborators();
    }

    // 3) Outbound delta for whatever changed this frame.
    if (this.sendDirty) {
      this.sendDirty = false;
      this.flushScene(false);
    }
  }

  private handleMessage(msg: ServerMessage) {
    switch (msg.type) {
      case "init": {
        if (msg.deleted) {
          this.ready = false;
          this.callbacks.onDeleted(msg.roomId);
          break;
        }
        this.ready = false;
        this.lastRemoteViewport = msg.viewport;
        const initialViewport = this.viewSync ? msg.viewport : null;
        if (initialViewport) {
          // Apply the room's view atomically with the scene, so the joining
          // device never broadcasts its old default view to everyone else.
          this.lastViewport = initialViewport;
          this.applyingViewportUntil = Date.now() + 300;
        }

        // Seed delta bookkeeping from what the server already holds. Local
        // elements that differ will be sent as a delta after the merge.
        this.syncedVersions.clear();
        this.sentPoints.clear();
        for (const element of msg.elements || []) {
          if (element?.id) this.syncedVersions.set(element.id, elementSig(element));
        }
        this.sentFiles = new Set(Object.keys(msg.files || {}));

        const elementsById = new Map<string, any>();
        for (const element of msg.elements || []) {
          if (element?.id) elementsById.set(element.id, element);
        }
        this.pendingRemote = {
          elementsById,
          files: msg.files || {},
          pointsAppends: [],
          initial: true,
          viewport: initialViewport,
        };

        this.users = msg.users || [];
        this.cursors.clear();
        this.collabDirty = true;
        this.callbacks.onUsers(this.users);
        this.callbacks.onStatus("live");
        if (msg.savedAt) this.noteSaved(msg.savedAt);
        this.scheduleFrame();
        break;
      }
      case "scene": {
        if (!this.ready && !this.pendingRemote?.initial) break;
        if (!this.pendingRemote) {
          this.pendingRemote = {
            elementsById: new Map(),
            files: {},
            pointsAppends: [],
            initial: false,
            viewport: null,
          };
        }
        for (const element of msg.elements || []) {
          if (!element?.id) continue;
          const queued = this.pendingRemote.elementsById.get(element.id);
          this.pendingRemote.elementsById.set(element.id, pickWinner(queued, element));
        }
        // Appends are order-sensitive: queue them in arrival order, never dedupe.
        if (Array.isArray(msg.pointsAppends)) {
          this.pendingRemote.pointsAppends.push(...msg.pointsAppends);
        }
        Object.assign(this.pendingRemote.files, msg.files || {});
        this.scheduleFrame();
        break;
      }
      case "cursor": {
        this.cursors.set(msg.userId, {
          pointer: msg.pointer,
          button: msg.button,
          selectedElementIds: msg.selectedElementIds || {},
        });
        this.collabDirty = true;
        this.scheduleFrame();
        break;
      }
      case "presence": {
        this.users = msg.users || [];
        for (const id of [...this.cursors.keys()]) {
          if (!this.users.some((user) => user.id === id)) this.cursors.delete(id);
        }
        this.collabDirty = true;
        this.callbacks.onUsers(this.users);
        this.scheduleFrame();
        break;
      }
      case "viewport":
        this.lastRemoteViewport = { scrollX: msg.scrollX, scrollY: msg.scrollY, zoom: msg.zoom };
        if (this.viewSync) {
          this.viewportDirty = true;
          this.scheduleFrame();
        }
        break;
      case "ack":
      case "saved":
        this.noteSaved(msg.at);
        break;
      case "deleted":
        this.callbacks.onDeleted(msg.roomId);
        break;
      default:
        break;
    }
  }

  private async applyRemote(
    remoteScene: any[],
    files: BinaryFiles,
    initial: boolean,
    viewport?: Viewport | null,
    pointsAppends: any[] = [],
  ) {
    const api = this.api;
    if (!api) return;

    const local = api.getSceneElementsIncludingDeleted() as any[];
    const localById = new Map<string, any>();
    for (const element of local) localById.set(element.id, element);

    // Reconstruct freehand strokes from append-only deltas. The base point
    // count (local element, or the init snapshot queued in this same batch)
    // must match the sender's startIndex exactly; on any divergence we skip
    // the append and let the periodic full resync heal the gap.
    const remoteById = new Map<string, any>();
    for (const element of remoteScene) {
      if (element?.id) remoteById.set(element.id, element);
    }
    const reconstructed: any[] = [];
    for (const append of pointsAppends) {
      const baseElement = append?.id
        ? (localById.get(append.id) ?? remoteById.get(append.id))
        : undefined;
      if (!baseElement || baseElement.type !== "freedraw" || baseElement.isDeleted) continue;
      const basePoints = Array.isArray(baseElement.points) ? baseElement.points : [];
      if (basePoints.length !== append.startIndex || !Array.isArray(append.points)) continue;
      reconstructed.push({
        ...baseElement,
        points: [...basePoints, ...append.points],
        pressures: [
          ...(Array.isArray(baseElement.pressures) ? baseElement.pressures : []),
          ...(Array.isArray(append.pressures) ? append.pressures : []),
        ],
        x: append.x ?? baseElement.x,
        y: append.y ?? baseElement.y,
        width: append.width ?? baseElement.width,
        height: append.height ?? baseElement.height,
        angle: append.angle ?? baseElement.angle,
        version: append.version,
        versionNonce: append.versionNonce,
        updated: append.updated ?? baseElement.updated,
      });
    }

    const effectiveRemote = reconstructed.length
      ? [...remoteScene, ...reconstructed]
      : remoteScene;
    const hasRemote =
      effectiveRemote.length > 0 || Object.keys(files || {}).length > 0;
    if (!hasRemote && !viewport) {
      if (initial) this.ready = true;
      return;
    }

    const utils = hasRemote ? await loadExcalidrawUtils() : null;
    if (this.destroyed) return;
    const remote = utils ? (utils.restoreElements(effectiveRemote, local) as any[]) : [];
    const merged = (
      utils
        ? utils.reconcileElements(local as never, remote as never, api.getAppState() as AppState)
        : local
    ).filter((element) => (element as any).type !== "selection");

    // Hydrate only files we don't already have locally.
    const existingFiles = api.getFiles();
    const newFiles = Object.values(files || {}).filter(
      (file: any) => file?.id && !existingFiles[file.id],
    );
    if (newFiles.length) api.addFiles(newFiles as never);
    for (const id of Object.keys(files || {})) this.sentFiles.add(id);

    // Mark winning remote copies as synced so we never echo them back.
    // Copies that lost to our local element stay unmarked, so the flush
    // below/afterwards sends our winning version to the room.
    for (const element of merged as any[]) {
      if (localById.get(element.id) !== element) {
        this.syncedVersions.set(element.id, elementSig(element));
      }
    }

    const localSyncable = local.filter((element) => element.type !== "selection");
    const unchanged =
      merged.length === localSyncable.length &&
      merged.every((element, index) => element === localSyncable[index]);
    if (initial) this.ready = true;
    if (unchanged && !viewport) return;

    api.updateScene({
      elements: merged as never,
      ...(viewport
        ? {
            appState: {
              scrollX: viewport.scrollX,
              scrollY: viewport.scrollY,
              zoom: { value: viewport.zoom as never },
            },
          }
        : {}),
      captureUpdate: NEVER_CAPTURE,
    });
  }

  private maybeSendViewport(force = false) {
    if (!this.viewSync || !this.ready) return;
    const api = this.api;
    if (!api) return;
    if (Date.now() < this.applyingViewportUntil) return;

    const state = api.getAppState();
    const viewport = {
      scrollX: state.scrollX,
      scrollY: state.scrollY,
      zoom: state.zoom?.value ?? 1,
    };
    const changed =
      force ||
      !this.lastViewport ||
      Math.abs(viewport.scrollX - this.lastViewport.scrollX) > 0.5 ||
      Math.abs(viewport.scrollY - this.lastViewport.scrollY) > 0.5 ||
      Math.abs(viewport.zoom - this.lastViewport.zoom) > 0.001;
    if (!changed) return;

    const now = Date.now();
    if (!force && now - this.lastViewportSentAt < 60) {
      // Trailing send: guarantee the final pan/zoom position reaches peers.
      if (this.viewportSendTimer === null) {
        this.viewportSendTimer = window.setTimeout(
          () => {
            this.viewportSendTimer = null;
            this.maybeSendViewport();
          },
          60 - (now - this.lastViewportSentAt),
        );
      }
      return;
    }
    this.lastViewportSentAt = now;
    this.lastViewport = viewport;
    this.send({ type: "viewport", ...viewport });
  }

  private applyViewport(viewport: Viewport) {
    const api = this.api;
    if (!api) return;
    this.lastViewport = viewport;
    this.applyingViewportUntil = Date.now() + 200;
    if (this.viewportGuardTimer !== null) window.clearTimeout(this.viewportGuardTimer);
    this.viewportGuardTimer = window.setTimeout(() => {
      this.viewportGuardTimer = null;
      this.maybeSendViewport();
    }, 220);
    api.updateScene({
      appState: {
        scrollX: viewport.scrollX,
        scrollY: viewport.scrollY,
        zoom: { value: viewport.zoom as never },
      },
      captureUpdate: NEVER_CAPTURE,
    });
  }

  /**
   * Send only what changed since the server last saw it: elements whose
   * version/nonce differ, plus image files the server doesn't have yet.
   * Freehand strokes that only grew send just the appended points.
   * With `force`, every element goes out (the 20s safety resync).
   */
  private flushScene(force: boolean) {
    const api = this.api;
    if (!api || !this.ready) return;

    const elements = api
      .getSceneElementsIncludingDeleted()
      .filter((element) => (element as any).type !== "selection") as any[];

    const changed: any[] = [];
    const changedSigs: Array<[string, string]> = [];
    const pointsAppends: any[] = [];
    const pointsToMark: Array<[string, { points: any[]; pressures: any[] }]> = [];
    for (const element of elements) {
      const sig = elementSig(element);
      if (!force && this.syncedVersions.get(element.id) === sig) continue;
      changedSigs.push([element.id, sig]);

      const points = Array.isArray(element.points) ? element.points : null;
      const pressures = Array.isArray(element.pressures) ? element.pressures : [];
      const prev = element.type === "freedraw" ? this.sentPoints.get(element.id) : undefined;
      const canAppend =
        !force &&
        prev &&
        element.type === "freedraw" &&
        !element.isDeleted &&
        points &&
        points.length > prev.points.length &&
        isPrefix(prev.points, points) &&
        isPrefix(prev.pressures, pressures);

      if (canAppend) {
        pointsAppends.push({
          id: element.id,
          startIndex: prev.points.length,
          points: points.slice(prev.points.length),
          pressures: pressures.slice(prev.pressures.length),
          x: element.x,
          y: element.y,
          width: element.width,
          height: element.height,
          angle: element.angle,
          version: element.version,
          versionNonce: element.versionNonce,
          updated: element.updated,
        });
      } else {
        changed.push(element);
      }
      if (element.type === "freedraw") {
        pointsToMark.push([
          element.id,
          { points: points || [], pressures },
        ]);
      }
    }

    const files: BinaryFiles = {};
    const fileIds: string[] = [];
    const cacheFiles: BinaryFiles = {};
    const allFiles = api.getFiles();
    for (const element of elements) {
      if (element.type !== "image" || element.isDeleted || !element.fileId) continue;
      const id = element.fileId as string;
      if (allFiles[id]) cacheFiles[id] = allFiles[id];
      if (!this.sentFiles.has(id) && allFiles[id] && !files[id]) {
        files[id] = allFiles[id];
        fileIds.push(id);
      }
    }

    // Keep the instant-open cache current (trailing 1s, off the hot path).
    this.scheduleSceneCache(elements, cacheFiles);

    if (!changed.length && !pointsAppends.length && !fileIds.length) return;

    if (
      !this.send({
        type: "scene",
        elements: changed,
        files,
        ...(pointsAppends.length ? { pointsAppends } : {}),
      })
    ) {
      return;
    }
    for (const [id, sig] of changedSigs) this.syncedVersions.set(id, sig);
    for (const id of fileIds) this.sentFiles.add(id);
    for (const [id, snapshot] of pointsToMark) this.sentPoints.set(id, snapshot);
    // Forget strokes that were deleted in this flush.
    for (const element of changed) {
      if (element.isDeleted) this.sentPoints.delete(element.id);
    }
    this.scheduleFullResync();
  }

  private scheduleSceneCache(elements: any[], files: BinaryFiles) {
    const api = this.api;
    if (!api || this.destroyed) return;
    const state = api.getAppState();
    this.pendingCache = {
      roomId: this.roomId,
      elements,
      files,
      viewport: {
        scrollX: state.scrollX,
        scrollY: state.scrollY,
        zoom: state.zoom?.value ?? 1,
      },
    };
    if (this.cacheTimer !== null) window.clearTimeout(this.cacheTimer);
    this.cacheTimer = window.setTimeout(() => {
      this.cacheTimer = null;
      const pending = this.pendingCache;
      this.pendingCache = null;
      if (pending && !this.destroyed) {
        void saveCachedScene(pending.roomId, {
          elements: pending.elements,
          files: pending.files,
          viewport: pending.viewport,
          savedAt: Date.now(),
        });
      }
    }, 1000);
  }

  private scheduleFullResync() {
    if (this.fullResyncTimer !== null || this.destroyed) return;
    this.fullResyncTimer = window.setTimeout(() => {
      this.fullResyncTimer = null;
      this.flushScene(true);
    }, FULL_RESYNC_MS);
  }

  private rebuildCollaborators() {
    const collaborators = new Map<SocketId, Collaborator>();
    const self = (user: User, cursor?: CursorState): Collaborator => ({
      username: user.name,
      color: user.color,
      isCurrentUser: true,
      id: user.id,
      ...(cursor || {}),
    });

    for (const user of this.users) {
      if (user.id === this.user.id) continue;
      const cursor = this.cursors.get(user.id);
      collaborators.set(user.id as SocketId, {
        username: user.name,
        color: user.color,
        ...(cursor || {}),
      });
    }
    collaborators.set(this.user.id as SocketId, self(this.user, this.cursors.get(this.user.id)));

    this.api?.updateScene({ collaborators });
  }
}
