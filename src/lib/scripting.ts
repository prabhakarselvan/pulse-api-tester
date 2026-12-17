// Sandboxed pre-request / post-response scripting.
//
// User scripts run inside a Web Worker (no DOM, no Tauri, no direct network)
// with a Postman-compatible `pm` API (see ./sandbox.ts). The worker is
// terminated after a timeout so a runaway script can't hang the app; time spent
// waiting on pm.sendRequest doesn't count against that budget.

import type { HttpRequest, HttpResponse } from "./types";
import type { CookieJarOp, SandboxInput, SandboxOutput } from "./sandbox";

export type {
  CookieJarOp,
  JarCookie,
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
  /** Performs pm.cookies.jar() operations. */
  cookieJar?: (op: CookieJarOp) => Promise<unknown>;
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
      if (d.type === "host") {
        // Time spent waiting on the host doesn't count against the script.
        if (inFlight++ === 0) pause();
        const reply = (msg: object) => {
          if (finished) return;
          worker.postMessage({ type: "hostResult", id: d.id, ...msg });
          if (--inFlight === 0) arm();
        };
        const handler =
          d.method === "sendRequest" ? opts.sendRequest : d.method === "cookieJar" ? opts.cookieJar : undefined;
        if (!handler) {
          reply({ error: d.method === "sendRequest" ? "pm.sendRequest isn't available here." : "The cookie jar isn't available here." });
          return;
        }
        Promise.resolve()
          .then(() => (handler as (a: unknown) => Promise<unknown>)(d.arg))
          .then(
            (result) => reply({ result }),
            (err) => reply({ error: err instanceof Error ? err.message : String(err) }),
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
