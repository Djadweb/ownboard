# Ownboard

**A private, real-time canvas that lives on your own machine.**

Ownboard is a self-hosted whiteboard built on the open-source [Excalidraw](https://github.com/excalidraw/excalidraw) editor. It adds unlimited scenes and folders, delta-synced collaboration, encrypted at-rest storage, a phone-as-tablet mode, and an MCP server so AI agents can draw into your canvases.

No cloud account. No third-party sync service. Your drawings stay on the server you run.

![Ownboard canvas](docs/screenshots/ownboard-hero.png)

## Why Ownboard?

- **Yours.** Scenes are saved on your server, not in someone else's cloud.
- **Fast.** Delta sync sends only the shapes that changed, coalesced to one pass per animation frame.
- **Private by default.** Runs on a Tailscale tailnet; scene contents are encrypted at rest.
- **Phone as tablet.** Draw with a finger on your phone and watch the laptop follow the same view in real time.
- **Agent-ready.** An MCP server lets Claude, Codex, Cursor, OpenCode, or any MCP client draw into a scene live.

## Features

| | |
| --- | --- |
| **Real-time canvas** | Full Excalidraw editor: shapes, arrows, freehand, text, images, frames, libraries, dark mode. |
| **Delta sync** | Only changed elements travel over the WebSocket (MessagePack-encoded); freehand strokes send only newly appended points. A full resync runs every 20 s as a safety net. |
| **Shared view** | Pan or zoom on any device and the others follow. Toggle **Sync view** off for independent navigation. |
| **Scenes & folders** | Unlimited scenes, folders, rename/move/delete, element counts, and a dashboard in the ☰ menu. |
| **Encrypted storage** | Scene files are AES-256-GCM encrypted at rest. Library metadata (names/folders) is plain JSON. |
| **Offline-safe** | Keep drawing if the socket drops; edits re-merge and persist on reconnect. |
| **Phone/tablet mode** | Installable PWA, full-screen canvas, touch drawing, right-drag/two-finger panning, no forced landscape. |
| **MCP server** | Stateless Streamable HTTP at `/mcp`; agents can list/create scenes and add, delete, or clear elements live. |
| **Access control** | Optional access code covering the UI, HTTP API, WebSocket, and MCP (cookie, `?code=`, or Bearer token). |
| **Compression** | Brotli/gzip for the app shell and assets. |

## Screenshots

| Menu | Scenes & folders |
| --- | --- |
| ![Ownboard menu](docs/screenshots/ownboard-menu.png) | ![Scenes and folders](docs/screenshots/ownboard-library.png) |

| Phone | Phone menu |
| --- | --- |
| ![Ownboard on a phone](docs/screenshots/ownboard-phone.png) | ![Ownboard phone menu](docs/screenshots/ownboard-phone-menu.png) |

## Architecture

```mermaid
flowchart LR
  P[Phone] -->|WSS| N[Ownboard Node server]
  L[Laptop] -->|WSS| N
  A[AI agent] -->|MCP / HTTP| N
  N -->|AES-256-GCM| R[(data/rooms/*.json)]
  N -->|plain index| I[(data/library.json)]
  N -->|static build| W[Web app]
```

One small Node process serves the built frontend, the WebSocket relay, the scene/folder API, and the MCP endpoint. There is no database: room contents are encrypted JSON files, and the library index is a small JSON catalog.

## Quick start

Requires **Node 20+** and npm.

```bash
npm install
npm run build
npm start
```

Open `http://127.0.0.1:3000`.

For development:

```bash
npm run dev
```

Vite runs on `5173` and proxies `/ws` and `/api` to the server on `3000`.

## Expose it on your tailnet

```bash
tailscale serve --bg --https=7443 3000
```

Tailscale prints a URL like:

```text
https://YOUR-MACHINE.YOUR-TAILNET.ts.net:7443
```

Any device logged into your tailnet can open it. Tailscale terminates HTTPS with a valid certificate and proxies WebSockets on the same URL, so no extra ports or reverse-proxy config are needed.

If port 443 is free, plain `tailscale serve --bg 3000` also works. For a public link (no Tailscale client required), use Funnel on an allowed port and set an access code first:

```bash
tailscale funnel --bg --https=8443 3000
```

> Funnel exposes the service to the internet. Use `ACCESS_CODE` and treat room links as secrets.

## Using Ownboard

- **Room**: in the ☰ menu, type a room name and press **Join**, or press **+** for a random private room.
- **Name**: the name shown on other devices' cursors.
- **Share room link**: copies the current room link, including the access code if you arrived with one.
- **Sync view** (on by default): every device shares pan/zoom. Turn it off to navigate independently.
- **Full screen**: browser fullscreen on desktop; on phones the canvas already fills the app and never rotates. Add to the Home Screen for a chrome-free window.
- **Right-drag**: pans the canvas; the right-click context menu is suppressed on the canvas (text fields keep their native menu).
- **Hover draw**: turn it on in the menu, then glide on a trackpad/mouse with **no click held** to draw freehand (the pen tool is selected for you). Click, leave the canvas, press `Esc`, or toggle it off to end the stroke — it is saved as a single undoable stroke. Note browsers cannot distinguish finger-glide contact from ordinary mouse hover, so this is an explicit toggle.
- **Scenes & folders**: opens the server-side dashboard; the scene you are in stays at the top.

The app shell is never cached (`no-store`), so a reload always picks up the latest build. Immutable hashed assets are cached for a year.

## Phone as tablet

1. Open the room link in Safari/Chrome on your phone.
2. Use **Share → Add to Home Screen** (or the browser's install prompt).
3. Launch Ownboard from the home screen and draw with a finger.
4. On the laptop, leave **Sync view** on — the laptop follows the phone's pan and zoom, and both show live cursors.

## Scenes & folders

Open **☰ → Scenes & folders** to manage everything saved on the server:

- Create, rename, and delete folders.
- Create, rename, move, and delete scenes.
- See element counts and last-saved dates.
- Jump into any scene.
- The default `main` scene cannot be deleted.

Deleting a folder only unfiles its scenes. Deleting a scene removes its encrypted room file and, if it was open in other tabs, those tabs are notified and moved back to `main`.

## MCP server

Ownboard speaks the Model Context Protocol over stateless Streamable HTTP at `POST /mcp`. Edits broadcast to connected browsers immediately, so you can watch an agent draw.

| Tool | Purpose |
| --- | --- |
| `list_scenes` | List scenes (optionally by folder). |
| `list_folders` | List folders. |
| `create_folder` | Create a folder. |
| `create_scene` | Create a scene; returns its `roomId` and URL. |
| `get_scene` | Read elements, file ids, viewport, and metadata. |
| `add_elements` | Add Excalidraw elements; partial elements get defaults. |
| `delete_elements` | Soft-delete elements by id. |
| `clear_scene` | Soft-delete every element in a scene. |
| `rename_scene` | Rename a scene. |
| `move_scene` | Move a scene into a folder. |
| `delete_scene` | Permanently delete a scene. |

Example client config (adjust the URL and remove `headers` if no access code is set):

```json
{
  "mcpServers": {
    "ownboard": {
      "type": "http",
      "url": "https://YOUR-MACHINE.YOUR-TAILNET.ts.net:7443/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_ACCESS_CODE"
      }
    }
  }
}
```

A minimal request:

```bash
curl -X POST https://YOUR-MACHINE.YOUR-TAILNET.ts.net:7443/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

The same operations are available as REST under `/api/library`, `/api/scenes`, and `/api/folders`.

## Security & privacy

- Scene contents are **AES-256-GCM encrypted at rest** in `data/rooms/`. The key is `data/server.key`, created on first run.
- **Back up `server.key` together with `data/rooms/`.** Without the key, saved scenes cannot be decrypted.
- The library index (`data/library.json`) stores names, folders, and timestamps in plain JSON.
- `ACCESS_CODE` protects the UI, HTTP API, WebSocket, and MCP. API/MCP clients can send `Authorization: Bearer <code>`.
- Tailscale keeps the service inside your tailnet by default. Funnel is optional and public; use the access code if you enable it.
- No telemetry or third-party sync service is included.
- Older plaintext room files are migrated to encrypted files on their next save.

## How sync works

1. Every editor change calls `onChange`. Sends and applies are coalesced to one pass per animation frame, and the editor bundle itself is lazy-loaded after the app shell paints.
2. Only elements whose `version`/`versionNonce` differ from what the server has are sent (MessagePack-encoded), plus image files that have not been sent yet. Freehand strokes that only grew send just the appended points. A full resync runs every 20 seconds. The last-seen scene per room is cached in IndexedDB so reopening paints instantly before reconciling.
3. The relay merges each delta per element: higher `version` wins; ties go to the lower `versionNonce`. Deletions are tombstones, so they propagate instead of resurrecting.
4. Receivers restore and reconcile with Excalidraw's own `reconcileElements()`. Remote updates use `CaptureUpdateAction.NEVER`, so they never enter your undo history.
5. Cursors use `onPointerUpdate` at ~30 fps. Pan/zoom is throttled to ~16 fps with a trailing send and an echo guard.
6. Room saves are debounced (250 ms for scenes, 1.5 s for viewport-only changes), encrypted and written atomically on a worker thread so saving never blocks sync.

Conflict resolution is last-writer-wins per element. There is no CRDT per-character text merge.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Local port. |
| `HOST` | `127.0.0.1` | Bind address; keep loopback when using Tailscale Serve/Funnel. |
| `DATA_DIR` | `./data/rooms` | Room files. The library key lives in the same parent directory. |
| `ACCESS_CODE` | empty | Enables the password screen, API/WS auth, and MCP Bearer auth. |

`DATA_DIR` can point at a persistent volume. The encryption key at `data/server.key` must travel with the rooms.

## Development

```bash
npm install
npm run dev          # Vite 5173 + server 3000
npm test             # protocol, library, MCP, encryption suites
npm run build        # type-check + production build
npm run test:browser # real-browser test (needs a running server)
```

`npm test` starts temporary servers and verifies delta sync, persistence, library/folder CRUD, encrypted storage with legacy migration and restart survival, MCP tools, and access-code protection.

`npm run test:browser` drives an installed Chrome/Edge against a running server. Set `BROWSER_PATH` if it cannot find one and `BASE_URL` to change the target. It covers live drawing sync (including freehand append deltas and the IndexedDB reopen cache), hover draw, view sync, the right-click guard + right-drag pan, the scenes dashboard on desktop and phone, and desktop fullscreen.

CI (GitHub Actions) runs `npm ci`, `npm run build`, and `npm test` on every push.

### Project layout

```text
server/
  index.mjs      Express, WebSocket relay, REST library, graceful shutdown
  library.mjs    Scene/folder catalog and CRUD
  mcp.mjs        MCP server (tools + HTTP transport)
  crypto.mjs     AES-256-GCM at-rest encryption
src/
  App.tsx        Excalidraw mount, menu, scenes dashboard, right-click guard
  collab.ts      WebSocket client, delta sync, reconciliation, viewport sync
  styles.css     App shell, menu controls, dashboard, toast
public/          PWA manifest and icons
scripts/         Windows host/autostart scripts and test suites
docs/screenshots Demo screenshots used in this README
```

### Windows host scripts

```powershell
powershell -ExecutionPolicy Bypass -File scripts\host.ps1
powershell -ExecutionPolicy Bypass -File scripts\stop-host.ps1
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1
```

`host.ps1` starts the server hidden, logs to `data/server.log`, and configures Tailscale Serve. `stop-host.ps1` asks the server to flush and exit via `data/stop` (external SIGTERM does not run handlers reliably on Windows). Autostart creates an **Ownboard** shortcut in the user's Startup folder.

## Known limitations

- Conflict resolution is per-element last-writer-wins; simultaneous edits to the same text element resolve to one version, not a character-level merge.
- Images are stored as base64 inside the encrypted room JSON; very large images increase save size and sync payloads.
- MCP accepts partial elements and fills defaults; it does not infer bindings between text and containers.
- `npm audit` reports transitive advisories inside Excalidraw's optional Mermaid/nanoid dependency chain. They cannot be cleared without downgrading Excalidraw; upstream fixes are pending. Ownboard is intended for a trusted tailnet.

## License & credits

Ownboard is released under the **MIT License** (see [LICENSE](LICENSE)).

It embeds the open-source **Excalidraw** editor, which is MIT licensed. Bundled fonts are licensed under the SIL Open Font License 1.1. See [NOTICE](NOTICE).

Excalidraw is a trademark of its respective owners. Ownboard is an independent project and is not affiliated with or endorsed by Excalidraw.
