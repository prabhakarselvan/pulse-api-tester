// Mock-server routes from a collection's saved examples.

import type { Collection, CollectionItem } from "./types";

export interface MockRoute {
  method: string;
  path: string;
  name: string;
  status: number;
  headers: [string, string][];
  body: string;
  delayMs: number;
}

/** The path part of a request URL: drops the scheme/host or a leading
 *  {{baseUrl}}, and the query string. `:id` / `{{id}}` stay as wildcards. */
export function routePath(url: string): string {
  let u = url.trim();
  u = u.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, ""); // scheme://host[:port]
  u = u.replace(/^\{\{[^{}]+\}\}/, ""); // leading {{baseUrl}}
  if (!u.startsWith("/")) {
    const slash = u.indexOf("/");
    u = slash >= 0 ? u.slice(slash) : "/"; // bare host typed without a scheme
  }
  u = u.split(/[?#]/)[0] || "/";
  return u.length > 1 ? u.replace(/\/+$/, "") : u;
}

export function mockRoutes(col: Collection): MockRoute[] {
  const out: MockRoute[] = [];
  const walk = (items: CollectionItem[]) => {
    for (const it of items) {
      if (it.kind === "request" && it.request) {
        for (const ex of it.examples ?? []) {
          out.push({
            method: (ex.request?.method || it.request.method || "GET").toUpperCase(),
            path: routePath(ex.request?.url || it.request.url),
            name: ex.name,
            status: ex.status || 200,
            headers: ex.headers.filter((h) => h.key).map((h) => [h.key, h.value] as [string, string]),
            body: ex.body,
            delayMs: 0,
          });
        }
      }
      if (it.children?.length) walk(it.children);
    }
  };
  walk(col.items);
  return out;
}
