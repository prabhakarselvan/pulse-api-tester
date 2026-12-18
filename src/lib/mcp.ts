// MCP (Model Context Protocol) client helpers: argument skeletons from a
// tool's JSON Schema, and readable views of tool / resource / prompt results.

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}
export interface McpResource {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
}
export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  default?: unknown;
  const?: unknown;
  description?: string;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}

/** A starting value for a schema: defaults, enums, then a blank of the type.
 *  Objects include required properties (all properties at the top level). */
export function sampleFor(schema: JsonSchema | undefined, depth = 0, top = true): unknown {
  if (!schema || depth > 4) return null;
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (schema.enum?.length) return schema.enum[0];
  const alt = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  if (!type && alt) return sampleFor(alt, depth, top);
  switch (type ?? (schema.properties ? "object" : undefined)) {
    case "string":
      return "";
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object": {
      const out: Record<string, unknown> = {};
      const req = new Set(schema.required ?? []);
      for (const [k, v] of Object.entries(schema.properties ?? {})) {
        if (top || req.has(k)) out[k] = sampleFor(v, depth + 1, false);
      }
      return out;
    }
    default:
      return null;
  }
}

/** The arguments editor's starting text for a tool. */
export const argsTemplate = (tool: McpTool) => JSON.stringify(sampleFor(tool.inputSchema ?? { type: "object" }) ?? {}, null, 2);

/** One line per parameter: name, type, required, description. */
export function paramsOf(schema: JsonSchema | undefined): { name: string; type: string; required: boolean; description: string }[] {
  const req = new Set(schema?.required ?? []);
  return Object.entries(schema?.properties ?? {}).map(([name, s]) => ({
    name,
    type: s.enum ? s.enum.map((e) => JSON.stringify(e)).join(" | ") : (Array.isArray(s.type) ? s.type.join(" | ") : (s.type ?? (s.properties ? "object" : "any"))) + (s.type === "array" && s.items?.type ? ` of ${s.items.type}` : ""),
    required: req.has(name),
    description: s.description ?? "",
  }));
}

/** Content blocks of a tool result / prompt message, ready to show. */
export type ContentView =
  | { kind: "text"; text: string; json?: unknown }
  | { kind: "image"; src: string; mimeType: string }
  | { kind: "audio"; src: string; mimeType: string }
  | { kind: "resource"; uri: string; text?: string; mimeType?: string }
  | { kind: "other"; json: unknown };

const asJson = (t: string): unknown => {
  const s = t.trim();
  if (!(s.startsWith("{") || s.startsWith("["))) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

export function contentViews(content: unknown): ContentView[] {
  if (!Array.isArray(content)) return [];
  return content.map((c: Record<string, unknown>): ContentView => {
    const t = c?.type;
    if (t === "text" && typeof c.text === "string") return { kind: "text", text: c.text, json: asJson(c.text) };
    if ((t === "image" || t === "audio") && typeof c.data === "string") {
      const mime = typeof c.mimeType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(c.mimeType) ? c.mimeType : t === "image" ? "image/png" : "audio/wav";
      return { kind: t, src: `data:${mime};base64,${c.data.replace(/[^A-Za-z0-9+/=]/g, "")}`, mimeType: mime };
    }
    if (t === "resource" && c.resource && typeof c.resource === "object") {
      const r = c.resource as Record<string, unknown>;
      return { kind: "resource", uri: String(r.uri ?? ""), text: typeof r.text === "string" ? r.text : undefined, mimeType: typeof r.mimeType === "string" ? r.mimeType : undefined };
    }
    if (t === "resource_link") return { kind: "resource", uri: String(c.uri ?? ""), mimeType: typeof c.mimeType === "string" ? c.mimeType : undefined };
    return { kind: "other", json: c };
  });
}

/** Does a stdio command line need confirming before Pulse runs it? */
export const TRUST_KEY = "mcp.trusted";
export function parseTrusted(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(-50) : [];
  } catch {
    return [];
  }
}
