// Sandboxed pre-request / post-response scripting.
//
// User scripts run inside a Web Worker (no DOM, no Tauri, no direct network)
// with a Postman-compatible `pm` API (see ./sandbox.ts). The worker is
// terminated after a timeout so a runaway script can't hang the app; time spent
// waiting on pm.sendRequest doesn't count against that budget.

import type { HttpRequest, HttpResponse } from "./types";
import type { SandboxInput, SandboxOutput } from "./sandbox";

export type {
  LogLine,
  SandboxExecution,
  SandboxInfo,
  SandboxScopes,
  TestResult,
} from "./sandbox";
export type ScriptResult = SandboxOutput;

export interface RunScriptOptions {
  /** Performs pm.sendRequest calls on the script's behalf. */
  sendRequest?: (req: HttpRequest) => Promise<HttpResponse>;
  /** Budget for the script itself, excluding sendRequest waits (default 5s). */
  timeoutMs?: number;
}

export function runScript(input: SandboxInput, opts: RunScriptOptions = {}): Promise<SandboxOutput> {
  return new Promise((resolve) => {
    const fallback = (error: string): SandboxOutput => ({
      request: input.request,
      scopes: input.scopes,
      tests: [],
      logs: [],
      error,
      execution: {},
      visualizer: null,
    });

    let worker: Worker;
    try {
      // Bundled same-origin worker (NOT a blob:) — a blob worker created from the
      // tauri:// scheme has an opaque origin that WebKit blocks under CSP.
      worker = new Worker(new URL("./scriptWorker.ts", import.meta.url), { type: "module" });
    } catch (e) {
      resolve(fallback(`Could not start script sandbox: ${String(e)}`));
      return;
    }

    const budget = opts.timeoutMs ?? 5000;
    let remaining = budget;
    let startedAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = 0;
    let finished = false;

    const finish = (out: SandboxOutput) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
      resolve(out);
    };
    const arm = () => {
      startedAt = Date.now();
      timer = setTimeout(
        () => finish(fallback(`Script timed out after ${budget / 1000}s.`)),
        Math.max(remaining, 0),
      );
    };
    const pause = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      remaining -= Date.now() - startedAt;
    };

    worker.onmessage = (e: MessageEvent) => {
      const d = e.data || {};
      if (d.type === "sendRequest") {
        if (inFlight++ === 0) pause();
        const reply = (msg: object) => {
          if (finished) return;
          worker.postMessage(msg);
          if (--inFlight === 0) arm();
        };
        if (!opts.sendRequest) {
          reply({ type: "sendRequestResult", id: d.id, error: "pm.sendRequest isn't available here." });
          return;
        }
        opts.sendRequest(d.request).then(
          (response) => reply({ type: "sendRequestResult", id: d.id, response }),
          (err) => reply({ type: "sendRequestResult", id: d.id, error: err instanceof Error ? err.message : String(err) }),
        );
        return;
      }
      if (d.type === "done") {
        const o = d.output as SandboxOutput | null;
        finish(
          o
            ? { ...o, tests: Array.isArray(o.tests) ? o.tests : [], logs: Array.isArray(o.logs) ? o.logs : [] }
            : fallback(d.error || "Script error."),
        );
      }
    };
    worker.onerror = (e: ErrorEvent) => finish(fallback(e.message || "Script error."));

    arm();
    worker.postMessage({ type: "run", input });
  });
}
