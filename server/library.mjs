import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class LibraryError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function assertValidId(id) {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new LibraryError(`Invalid scene id: ${String(id)}`, 400);
  }
  return id;
}

function cleanName(raw, fallback = "") {
  const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ").slice(0, 80) : "";
  return name || fallback;
}

function slugify(raw) {
  const slug = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return slug || "scene";
}

/**
 * Scene/folder catalog persisted in library.json next to the room files.
 * Room contents themselves live in RoomStore (encrypted at rest); this only
 * tracks names, folders, timestamps and deleted-scene tombstones.
 */
export class LibraryStore {
  constructor(dataDir, roomsDir, store) {
    this.file = path.join(dataDir, "library.json");
    this.roomsDir = roomsDir;
    this.store = store;
    this.folders = []; // [{ id, name, createdAt }]
    this.scenes = new Map(); // roomId -> { name, folderId, createdAt, updatedAt }
    this.deleted = new Set(); // tombstoned roomIds (deletion must stick)
    this.saveTimer = null;
    this.load();
    this.discover();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(parsed.folders)) {
        this.folders = parsed.folders.filter(
          (folder) => folder && typeof folder.id === "string" && typeof folder.name === "string",
        );
      }
      if (parsed.scenes && typeof parsed.scenes === "object") {
        for (const [id, entry] of Object.entries(parsed.scenes)) {
          if (!ID_PATTERN.test(id) || !entry || typeof entry !== "object") continue;
          this.scenes.set(id, {
            name: cleanName(entry.name, id),
            folderId: typeof entry.folderId === "string" ? entry.folderId : null,
            createdAt: Number(entry.createdAt) || 0,
            updatedAt: Number(entry.updatedAt) || 0,
          });
        }
      }
      if (Array.isArray(parsed.deleted)) {
        for (const id of parsed.deleted) if (typeof id === "string") this.deleted.add(id);
      }
      // Drop folder references that no longer exist.
      const folderIds = new Set(this.folders.map((folder) => folder.id));
      for (const entry of this.scenes.values()) {
        if (entry.folderId && !folderIds.has(entry.folderId)) entry.folderId = null;
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`[library] load:`, error.message);
    }
  }

  /** Register any room files that predate the library (e.g. the default scene). */
  discover() {
    let changed = false;
    try {
      for (const file of fs.readdirSync(this.roomsDir)) {
        if (!file.endsWith(".json")) continue;
        const id = file.slice(0, -".json".length);
        if (!ID_PATTERN.test(id) || this.scenes.has(id) || this.deleted.has(id)) continue;
        let createdAt = 0;
        try {
          createdAt = Math.round(fs.statSync(path.join(this.roomsDir, file)).mtimeMs);
        } catch {
          // ignore
        }
        this.scenes.set(id, { name: id, folderId: null, createdAt, updatedAt: createdAt });
        changed = true;
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`[library] discover:`, error.message);
    }
    if (changed) this.scheduleSave();
  }

  scheduleSave() {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 250);
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(
        tmp,
        JSON.stringify({
          folders: this.folders,
          scenes: Object.fromEntries(this.scenes),
          deleted: [...this.deleted],
        }),
      );
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error(`[library] save:`, error.message);
    }
  }

  isDeleted(id) {
    return this.deleted.has(id);
  }

  ensureScene(id) {
    if (this.deleted.has(id)) return null;
    let entry = this.scenes.get(id);
    if (!entry) {
      entry = { name: id, folderId: null, createdAt: Date.now(), updatedAt: 0 };
      this.scenes.set(id, entry);
      this.scheduleSave();
    }
    return entry;
  }

  touchScene(id, at) {
    const entry = this.ensureScene(id);
    if (!entry) return;
    if (at > entry.updatedAt) entry.updatedAt = at;
    this.scheduleSave();
  }

  sceneSummary(id) {
    const entry = this.scenes.get(id);
    if (!entry) return null;
    return {
      roomId: id,
      name: entry.name,
      folderId: entry.folderId,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      elementCount: this.store?.peekElementCount(id) ?? 0,
    };
  }

  listFolders() {
    return this.folders.map((folder) => ({
      ...folder,
      sceneCount: [...this.scenes.values()].filter((scene) => scene.folderId === folder.id).length,
    }));
  }

  listScenes() {
    return [...this.scenes.keys()]
      .map((id) => this.sceneSummary(id))
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  }

  folderOrThrow(id) {
    const folder = this.folders.find((entry) => entry.id === id);
    if (!folder) throw new LibraryError(`Folder not found: ${id}`, 404);
    return folder;
  }

  sceneOrThrow(id) {
    assertValidId(id);
    const entry = this.scenes.get(id);
    if (!entry) throw new LibraryError(`Scene not found: ${id}`, 404);
    return entry;
  }

  createFolder(rawName) {
    const name = cleanName(rawName);
    if (!name) throw new LibraryError("Folder name is required", 400);
    let id = `folder-${crypto.randomUUID().slice(0, 8)}`;
    while (this.folders.some((folder) => folder.id === id)) {
      id = `folder-${crypto.randomUUID().slice(0, 8)}`;
    }
    const folder = { id, name, createdAt: Date.now() };
    this.folders.push(folder);
    this.save();
    return { ...folder, sceneCount: 0 };
  }

  renameFolder(id, rawName) {
    const folder = this.folderOrThrow(id);
    const name = cleanName(rawName);
    if (!name) throw new LibraryError("Folder name is required", 400);
    folder.name = name;
    this.save();
    return this.listFolders().find((entry) => entry.id === id);
  }

  deleteFolder(id) {
    this.folderOrThrow(id);
    this.folders = this.folders.filter((folder) => folder.id !== id);
    for (const entry of this.scenes.values()) {
      if (entry.folderId === id) entry.folderId = null;
    }
    this.save();
    return { ok: true, folderId: id };
  }

  createScene({ name, folderId, roomId } = {}) {
    if (folderId !== undefined && folderId !== null) this.folderOrThrow(folderId);

    let id;
    if (roomId !== undefined && roomId !== null && roomId !== "") {
      id = assertValidId(String(roomId).trim());
      if (this.scenes.has(id)) {
        throw new LibraryError(`Scene already exists: ${id}`, 409);
      }
    } else {
      const base = slugify(name);
      do {
        id = `${base}-${crypto.randomBytes(3).toString("hex")}`;
      } while (
        this.scenes.has(id) ||
        this.deleted.has(id) ||
        fs.existsSync(path.join(this.roomsDir, `${id}.json`))
      );
    }

    // Explicitly (re)creating an id clears any deletion tombstone.
    this.deleted.delete(id);
    this.scenes.set(id, {
      name: cleanName(name, id),
      folderId: folderId ?? null,
      createdAt: Date.now(),
      updatedAt: 0,
    });
    this.save();
    return this.sceneSummary(id);
  }

  renameScene(id, { name, folderId } = {}) {
    const entry = this.sceneOrThrow(id);
    if (name !== undefined) {
      const cleaned = cleanName(name);
      if (!cleaned) throw new LibraryError("Scene name is required", 400);
      entry.name = cleaned;
    }
    if (folderId !== undefined) {
      if (folderId !== null) this.folderOrThrow(folderId);
      entry.folderId = folderId;
    }
    this.save();
    return this.sceneSummary(id);
  }

  deleteScene(id) {
    assertValidId(id);
    if (id === "main") {
      throw new LibraryError("The default scene cannot be deleted", 400);
    }
    this.sceneOrThrow(id);
    this.scenes.delete(id);
    this.deleted.add(id);
    this.save();
    this.store?.deleteRoom(id);
    return { ok: true, roomId: id };
  }
}
