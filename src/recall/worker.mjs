import { parentPort } from "node:worker_threads";
import { openDb } from "./db.mjs";
import { syncAllSessions } from "./sync.mjs";
import { querySessions } from "./query.mjs";

let db;
parentPort.on("message", ({ id, options }) => {
  try {
    db ??= openDb();
    const result = options ? querySessions(db, options) : syncAllSessions(db);
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
