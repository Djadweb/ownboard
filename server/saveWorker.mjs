import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { encryptJSON } from "./crypto.mjs";

/**
 * Off-main-thread saver: encrypts room snapshots and writes them atomically.
 * Messages are processed sequentially, so saves for a room stay in order.
 */
let key = null;

parentPort.on("message", (message) => {
  if (message?.type === "init") {
    key = Buffer.from(message.keyHex, "hex");
    return;
  }
  if (message?.type !== "save") return;

  const { seq, id, target, payload } = message;
  try {
    const encrypted = encryptJSON(payload, key);
    const tmp = `${target}.worker.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(encrypted));
    fs.renameSync(tmp, target);
    parentPort.postMessage({ type: "saved", seq, id, ok: true });
  } catch (error) {
    parentPort.postMessage({
      type: "saved",
      seq,
      id,
      ok: false,
      error: String(error?.message || error),
    });
  }
});
