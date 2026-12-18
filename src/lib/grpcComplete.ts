// Autocomplete for a gRPC message written as JSON: the message's field names
// (with their types) where a key goes, and enum names / true / false where a
// value goes — worked out from the cursor's place in the (unfinished) JSON.

import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { Field, Schema } from "./protobuf";

type Seg = string | number;

export interface JsonSpot {
  /** Keys/indexes from the root to the object or array the cursor is in. */
  path: Seg[];
  /** "key": a property name goes here; "value": a value does. */
  mode: "key" | "value";
  /** For a value in an object: the property it belongs to. */
  key?: string;
  /** Where the typed word starts (after the opening quote when quoted). */
  from: number;
  /** Inside quotes already. */
  quoted: boolean;
}

interface Frame {
  kind: "obj" | "arr";
  key?: string;
  idx: number;
  expectKey: boolean;
}

/** Where the cursor is in a JSON document that may be unfinished. */
export function jsonSpot(text: string, pos: number): JsonSpot | null {
  const stack: Frame[] = [];
  const path = () => stack.slice(0, -1).map((f) => (f.kind === "obj" ? f.key ?? "" : f.idx));
  let i = 0;
  while (i < pos) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      let s = "";
      while (j < text.length && text[j] !== '"' && text[j] !== "\n") {
        if (text[j] === "\\") {
          s += text[j + 1] ?? "";
          j += 2;
        } else s += text[j++];
      }
      if (j >= pos) {
        const top = stack[stack.length - 1];
        if (!top) return null;
        if (top.kind === "obj") return top.expectKey ? { path: path(), mode: "key", from: i + 1, quoted: true } : { path: path(), mode: "value", key: top.key, from: i + 1, quoted: true };
        return { path: path(), mode: "value", from: i + 1, quoted: true };
      }
      const top = stack[stack.length - 1];
      if (top?.kind === "obj" && top.expectKey) top.key = s;
      i = j + 1;
      continue;
    }
    const top = stack[stack.length - 1];
    if (c === "{") stack.push({ kind: "obj", idx: 0, expectKey: true });
    else if (c === "[") stack.push({ kind: "arr", idx: 0, expectKey: false });
    else if (c === "}" || c === "]") stack.pop();
    else if (c === ":" && top?.kind === "obj") top.expectKey = false;
    else if (c === "," && top) {
      if (top.kind === "obj") {
        top.expectKey = true;
        top.key = undefined;
      } else top.idx++;
    }
    i++;
  }
  const top = stack[stack.length - 1];
  if (!top) return null;
  let k = pos;
  while (k > 0 && /[\w$]/.test(text[k - 1])) k--;
  if (top.kind === "obj") return top.expectKey ? { path: path(), mode: "key", from: k, quoted: false } : { path: path(), mode: "value", key: top.key, from: k, quoted: false };
  return { path: path(), mode: "value", from: k, quoted: false };
}

/** Messages written in JSON as something other than an object of fields. */
const SPECIAL_JSON = new Set([
  "google.protobuf.Timestamp", "google.protobuf.Duration", "google.protobuf.FieldMask", "google.protobuf.Struct",
  "google.protobuf.Value", "google.protobuf.ListValue", "google.protobuf.Any", "google.protobuf.DoubleValue",
  "google.protobuf.FloatValue", "google.protobuf.Int64Value", "google.protobuf.UInt64Value", "google.protobuf.Int32Value",
  "google.protobuf.UInt32Value", "google.protobuf.BoolValue", "google.protobuf.StringValue", "google.protobuf.BytesValue",
]);

type Resolved = { kind: "message"; type: string } | { kind: "list"; field: Field } | { kind: "map"; field: Field } | { kind: "scalar"; field: Field } | null;

/** What lives at `path` under the message `root`. */
function resolve(schema: Schema, root: string, path: Seg[]): Resolved {
  let cur: Resolved = { kind: "message", type: root };
  for (const seg of path) {
    if (!cur) return null;
    let f: Field | undefined;
    if (cur.kind === "message") {
      f = schema.messages.get(cur.type)?.byName.get(String(seg));
      if (!f) return null;
      cur = f.map ? { kind: "map", field: f } : f.repeated ? { kind: "list", field: f } : f.type === "message" || f.type === "group" ? { kind: "message", type: f.typeName! } : { kind: "scalar", field: f };
      continue;
    }
    if (cur.kind === "map") f = cur.field.map!.value;
    else if (cur.kind === "list") f = { ...cur.field, repeated: false };
    else return null;
    cur = f.type === "message" || f.type === "group" ? { kind: "message", type: f.typeName! } : { kind: "scalar", field: f };
  }
  return cur;
}

function typeLabel(f: Field): string {
  const short = (n?: string) => (n ? n.split(".").pop()! : "");
  if (f.map) return `map<${f.map.key.type}, ${short(f.map.value.typeName) || f.map.value.type}>`;
  const t = f.typeName ? short(f.typeName) : f.type;
  return f.repeated ? `repeated ${t}` : t;
}

function valueOptions(schema: Schema, f: Field, quoted: boolean): Completion[] {
  if (f.type === "enum") {
    return (schema.enums.get(f.typeName!)?.values ?? []).map((v) => ({ label: v.name, apply: quoted ? v.name : `"${v.name}"`, type: "enum", detail: String(v.number) }));
  }
  if (f.type === "bool" && !quoted) return ["true", "false"].map((label) => ({ label, type: "keyword" }));
  return [];
}

/** Completions for the message of type `typeName` being written in `ctx`. */
export function messageCompletions(ctx: CompletionContext, schema: Schema, typeName: string): CompletionResult | null {
  const text = ctx.state.doc.toString();
  const spot = jsonSpot(text, ctx.pos);
  if (!spot) return null;
  const word = text.slice(spot.from, ctx.pos);
  if (!ctx.explicit && !spot.quoted && !word) return null;
  if (spot.mode === "key") {
    const at = resolve(schema, typeName, spot.path);
    if (at?.kind !== "message" || SPECIAL_JSON.has(at.type)) return null;
    const msg = schema.messages.get(at.type);
    if (!msg) return null;
    const options: Completion[] = msg.fields.map((f) => ({
      label: f.name,
      detail: typeLabel(f),
      info: f.oneof ? `One of the “${f.oneof}” choices — set only one.` : undefined,
      type: "property",
      apply: spot.quoted ? f.name : `"${f.name}": `,
    }));
    return { from: spot.from, options, validFor: /^[\w]*$/ };
  }
  // A value: in an object it belongs to `key`; in a list, to the list's field.
  let field: Field | undefined;
  if (spot.key !== undefined) {
    const at = resolve(schema, typeName, spot.path);
    if (at?.kind === "message") field = schema.messages.get(at.type)?.byName.get(spot.key);
    else if (at?.kind === "map") field = at.field.map!.value;
  } else {
    const at = resolve(schema, typeName, spot.path);
    if (at?.kind === "list") field = { ...at.field, repeated: false };
  }
  if (!field || field.repeated || field.map) return null;
  const options = valueOptions(schema, field, spot.quoted);
  return options.length ? { from: spot.from, options, validFor: /^[\w]*$/ } : null;
}

/** An editor extension completing a gRPC message; `get` returns the schema
 *  and message type to use right now (or null when there's none yet). */
export function grpcMessageCompletion(get: () => { schema: Schema; type: string } | null): Extension {
  return EditorState.languageData.of(() => [
    {
      autocomplete: (ctx: CompletionContext) => {
        const c = get();
        return c ? messageCompletions(ctx, c.schema, c.type) : null;
      },
    },
  ]);
}
