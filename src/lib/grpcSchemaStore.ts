// Where a gRPC request's service definition comes from, cached per server
// (reflection) or per set of .proto files, shared by every component.

import { useEffect, useSyncExternalStore } from "react";
import * as api from "./api";
import { buildSchema, encodeMessage, fromBase64, parseMessageJson, rawFilesFromProto, toBase64, type RawFile, type Schema } from "./protobuf";
import { decodeDescriptorSet, decodeFileDescriptor, reflect } from "./grpcReflection";
import type { HttpRequest, ProtoFile } from "./types";

export interface SchemaEntry {
  status: "idle" | "loading" | "ready" | "error";
  source: "reflection" | "proto";
  schema?: Schema;
  error?: string;
  /** When the definition was read. */
  at?: number;
  /** Remembered from an earlier session — not re-read from the server yet. */
  cached?: boolean;
  /** We already tried to re-read it this session (and it failed): don't retry on every call. */
  checked?: boolean;
}

const entries = new Map<string, SchemaEntry>();
const pending = new Map<string, Promise<Schema>>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const IDLE_REFLECT: SchemaEntry = { status: "idle", source: "reflection" };

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export const schemaSource = (req: HttpRequest): "reflection" | "proto" => (req.grpc?.source === "proto" ? "proto" : "reflection");

/** Fill in {{name}} from `vars` (other references stay as they are). */
export function fillVars(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*([^{}$][^{}]*?)\s*\}\}/g, (all, name: string) => (Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : all));
}

// The files' key, worked out once per (immutable) list.
const fileKeys = new WeakMap<ProtoFile[], string>();
const EMPTY_FILES: ProtoFile[] = [];

/** The cache key: the files, or the server address with variables filled in
 *  (so {{host}} in dev and prod don't share a definition). */
export function schemaKey(req: HttpRequest, url = req.url): string {
  if (schemaSource(req) === "proto") {
    const files = req.grpc?.protoFiles ?? EMPTY_FILES;
    let k = fileKeys.get(files);
    if (!k) {
      k = `proto:${fnv(JSON.stringify(files))}`;
      fileKeys.set(files, k);
    }
    return k;
  }
  return `reflect:${url.trim().toLowerCase()}`;
}

/** Build a schema from saved files: .proto text and compiled descriptor sets. */
export function schemaFromFiles(files: ProtoFile[]): Schema {
  if (!files.length) throw new Error("Add the service's .proto files (or switch to server reflection).");
  const text = files.filter((f) => !f.content.startsWith("base64:"));
  const sets: RawFile[] = files
    .filter((f) => f.content.startsWith("base64:"))
    .flatMap((f) => {
      try {
        return decodeDescriptorSet(fromBase64(f.content.slice(7)));
      } catch (e) {
        throw new Error(`${f.name} isn't a descriptor set: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  const schema = buildSchema([...sets, ...rawFilesFromProto(text)]);
  if (!schema.services.length) throw new Error("These files define no services — add the file with the `service` block.");
  return schema;
}

export const reflectionPrefKey = (url: string) => `grpc.reflect.${fnv(url.trim().toLowerCase())}`;

function snapshot(key: string, req: HttpRequest): SchemaEntry {
  const hit = entries.get(key);
  if (hit) return hit;
  if (key.startsWith("proto:")) {
    // Parsing is quick and has no side effects: do it on first look.
    let e: SchemaEntry;
    try {
      e = { status: "ready", source: "proto", schema: schemaFromFiles(req.grpc?.protoFiles ?? []), at: Date.now() };
    } catch (err) {
      e = { status: "error", source: "proto", error: err instanceof Error ? err.message : String(err) };
    }
    entries.set(key, e);
    return e;
  }
  return IDLE_REFLECT;
}

/** Load the definition remembered from an earlier session, if any. */
async function restore(key: string, url: string) {
  if (entries.has(key) || !url.trim()) return;
  try {
    const raw = await api.getUiPref(reflectionPrefKey(url));
    if (!raw || entries.has(key)) return;
    const saved = JSON.parse(raw) as { at: number; files: string[] };
    const schema = buildSchema(saved.files.map((b) => decodeFileDescriptor(fromBase64(b))));
    schema.services = schema.services.filter((s) => !s.fullName.startsWith("grpc.reflection."));
    entries.set(key, { status: "ready", source: "reflection", schema, at: saved.at, cached: true });
    emit();
  } catch {
    /* nothing remembered */
  }
}

/** The schema for this request: from the saved files, or by asking the server. */
export async function ensureSchema(req: HttpRequest, vars: Record<string, string>, force = false): Promise<Schema> {
  const url = fillVars(req.url, vars);
  const key = schemaKey(req, url);
  if (schemaSource(req) === "proto") {
    if (force) entries.delete(key);
    const e = snapshot(key, req);
    if (e.schema) return e.schema;
    throw new Error(e.error ?? "The .proto files couldn't be read.");
  }
  const hit = entries.get(key);
  if (hit?.schema && !force && (!hit.cached || hit.checked)) return hit.schema;
  const running = pending.get(key);
  if (running) return running;
  if (!req.url.trim()) throw new Error("Enter the server address first, like localhost:50051.");
  const prev = entries.get(key);
  entries.set(key, { ...(prev ?? IDLE_REFLECT), status: "loading" });
  emit();
  const run = (async () => {
    try {
      const { schema, files } = await reflect(async (path, messages) => {
        const r = await api.grpcCall(req, vars, path, messages.map(toBase64));
        const out = { messages: [] as Uint8Array[], code: 2, message: "The call ended without a status." };
        for (const e of r.events) {
          if (e.kind === "message") out.messages.push(fromBase64(e.data));
          else if (e.kind === "end") {
            out.code = e.code;
            out.message = e.message;
          }
        }
        return out;
      });
      const at = Date.now();
      entries.set(key, { status: "ready", source: "reflection", schema, at });
      const blob = JSON.stringify({ at, files: files.map(toBase64) });
      if (blob.length < 2_000_000) void api.setUiPref(reflectionPrefKey(url), blob).catch(() => {});
      return schema;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      // Keep a remembered definition usable when the server can't be reached.
      if (prev?.schema && !force) {
        entries.set(key, { ...prev, status: "ready", checked: true });
        return prev.schema;
      }
      entries.set(key, { status: "error", source: "reflection", error, schema: prev?.schema, at: prev?.at, cached: prev?.cached });
      throw new Error(error);
    } finally {
      pending.delete(key);
      emit();
    }
  })();
  pending.set(key, run);
  return run;
}

/** Subscribe a component to this request's schema. `url` is the address
 *  with variables filled in. */
export function useGrpcSchema(req: HttpRequest, url: string): SchemaEntry & { key: string } {
  const key = schemaKey(req, url);
  const entry = useSyncExternalStore(subscribe, () => snapshot(key, req));
  useEffect(() => {
    if (key.startsWith("reflect:")) void restore(key, url);
  }, [key, url]);
  return { ...entry, key };
}

/** Resolve {{variables}}, parse the JSON and encode it as `typeName`. */
export async function encodeText(text: string, typeName: string, schema: Schema, vars: Record<string, string>): Promise<Uint8Array> {
  const resolved = text.includes("{{") ? await api.resolveText(text, vars) : text;
  return encodeMessage(schema, typeName, parseMessageJson(resolved));
}
