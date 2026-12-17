// Render pm.visualizer.set(template, data) output: Handlebars (as in Postman)
// into a standalone page, with `pm.getData(cb)` available to its scripts.

import { isWindows } from "./platform";

const BASE_STYLE = `
  :root { color-scheme: light; }
  body { margin: 12px; font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1e293b; background: #fff; }
  table { border-collapse: collapse; }
  th, td { border: 1px solid #cbd5e1; padding: 4px 8px; text-align: left; vertical-align: top; }
  th { background: #f1f5f9; }
`;

/** JSON that is safe to embed inside a <script> element. */
function scriptJson(v: unknown): string {
  return (JSON.stringify(v ?? null) ?? "null")
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** The full HTML document for a visualization. Throws on template errors. */
export async function renderVisualizerHtml(template: string, data: unknown): Promise<string> {
  const Handlebars = (await import("handlebars")).default;
  const body = Handlebars.compile(String(template))(data ?? {});
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<script>window.pm = { getData: function (cb) { try { cb(null, ${scriptJson(data)}); } catch (e) { console.error(e); } } };</script>
<style>${BASE_STYLE}</style></head>
<body>${body}</body></html>`;
}

/** Where the app serves a stored visualization (see src-tauri/src/visualizer.rs). */
export function visualizationUrl(id: string): string {
  return isWindows ? `http://pulseviz.localhost/${id}` : `pulseviz://localhost/${id}`;
}
