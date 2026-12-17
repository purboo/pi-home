import { Worker } from "node:worker_threads";

// Neither synchronous SQLite nor filesystem scans belong on the tmux command queue.
export function recallService() {
  const pending = new Map();
  let worker, timer, sequence = 0, lastSync = 0, syncing = false;
  function startWorker() {
    const child = new Worker(new URL("./worker.mjs", import.meta.url));
    child.on("message", ({ id, result, error }) => {
      const request = pending.get(id);
      pending.delete(id);
      if (error) request?.reject(new Error(error));
      else request?.resolve(result);
    });
    function failed(error) {
      if (worker !== child) return;
      worker = null;
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    }
    child.on("error", failed);
    child.on("exit", () => failed(new Error("History worker stopped")));
    return child;
  }
  function request(options) {
    return new Promise((resolve, reject) => {
      worker ??= startWorker();
      const id = ++sequence;
      worker.postMessage({ id, options });
      pending.set(id, { resolve, reject });
    });
  }
  function sync() {
    if (syncing || Date.now() - lastSync < 5000) return;
    lastSync = Date.now();
    syncing = true;
    request().catch(error => console.error("Recall sync:", error.message)).finally(() => { syncing = false; });
  }
  return {
    start() { sync(); timer = setInterval(sync, 60000).unref(); },
    sync, query: request,
    close() { clearInterval(timer); return worker?.terminate(); },
  };
}
