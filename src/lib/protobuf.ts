// Protobuf for gRPC requests: read .proto files (or descriptors from server
// reflection), turn the JSON a user writes into protobuf bytes and replies
// back into JSON (the proto3 JSON mapping, keeping .proto field names), and
// build example messages.

export type Scalar =
  | "double" | "float" | "int64" | "uint64" | "int32" | "fixed64" | "fixed32" | "bool"
  | "string" | "bytes" | "uint32" | "sfixed32" | "sfixed64" | "sint32" | "sint64";
export type FieldType = Scalar | "message" | "enum" | "group";

const SCALARS = new Set<string>([
  "double", "float", "int64", "uint64", "int32", "fixed64", "fixed32", "bool",
  "string", "bytes", "uint32", "sfixed32", "sfixed64", "sint32", "sint64",
]);
const LONG = new Set<string>(["int64", "uint64", "sint64", "fixed64", "sfixed64"]);

// --- Files as read from .proto text or descriptors (names not yet resolved). ---

export interface RawField {
  name: string;
  number: number;
  label: "optional" | "required" | "repeated";
  /** Unset when `typeName` still has to be resolved to a message or enum. */
  type?: FieldType;
  typeName?: string;
  oneofIndex?: number;
  jsonName?: string;
  packed?: boolean;
  proto3Optional?: boolean;
}
export interface RawEnum { name: string; values: { name: string; number: number }[] }
export interface RawMessage { name: string; fields: RawField[]; nested: RawMessage[]; enums: RawEnum[]; oneofs: string[]; mapEntry?: boolean }
export interface RawMethod { name: string; input: string; output: string; clientStreaming: boolean; serverStreaming: boolean }
export interface RawService { name: string; methods: RawMethod[] }
export interface RawFile {
  name: string;
  package: string;
  syntax: "proto2" | "proto3" | "editions";
  deps: string[];
  messages: RawMessage[];
  enums: RawEnum[];
  services: RawService[];
}

// --- The resolved schema. ---

export interface Field {
  name: string;
  jsonName: string;
  number: number;
  repeated: boolean;
  type: FieldType;
  /** Full name (no leading dot) of the message or enum. */
  typeName?: string;
  oneof?: string;
  packed: boolean;
  /** Set/unset is tracked (proto2, proto3 `optional`, oneofs, messages). */
  presence: boolean;
  map?: { key: Field; value: Field };
}
export interface MessageType {
  fullName: string;
  fields: Field[];
  byNumber: Map<number, Field>;
  byName: Map<string, Field>;
  oneofs: string[];
  mapEntry: boolean;
}
export interface EnumType { fullName: string; values: { name: string; number: number }[] }
export interface Method {
  name: string;
  service: string;
  /** "package.Service/Method" — the HTTP/2 path without the leading slash. */
  path: string;
  input: string;
  output: string;
  clientStreaming: boolean;
  serverStreaming: boolean;
}
export interface Service { fullName: string; name: string; methods: Method[]; file: string }
export interface Schema {
  messages: Map<string, MessageType>;
  enums: Map<string, EnumType>;
  services: Service[];
  files: string[];
}

export function callKind(m: Pick<Method, "clientStreaming" | "serverStreaming">): "unary" | "server" | "client" | "bidi" {
  return m.clientStreaming ? (m.serverStreaming ? "bidi" : "client") : m.serverStreaming ? "server" : "unary";
}
export const CALL_LABEL = { unary: "Unary", server: "Server streaming", client: "Client streaming", bidi: "Bidirectional streaming" } as const;

// ---------------------------------------------------------------------------
// .proto text
// ---------------------------------------------------------------------------

interface Tok { t: "id" | "num" | "str" | "sym"; v: string; line: number }

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  const num = /0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v") {
      i++;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      const end = e < 0 ? src.length : e + 2;
      for (let k = i; k < end; k++) if (src[k] === "\n") line++;
      i = end;
    } else if (c === '"' || c === "'") {
      let v = "";
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\n") throw new Error(`Line ${line}: a string isn't closed.`);
        if (src[i] === "\\") {
          const n = src[i + 1];
          const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'", a: "\x07", b: "\b", f: "\f", v: "\v", "?": "?" };
          if (n in simple) {
            v += simple[n];
            i += 2;
          } else if (n === "x" || n === "X") {
            const m = /^[0-9a-fA-F]{1,2}/.exec(src.slice(i + 2));
            v += String.fromCharCode(parseInt(m?.[0] ?? "0", 16));
            i += 2 + (m?.[0].length ?? 0);
          } else if (/[0-7]/.test(n)) {
            const m = /^[0-7]{1,3}/.exec(src.slice(i + 1))!;
            v += String.fromCharCode(parseInt(m[0], 8));
            i += 1 + m[0].length;
          } else if (n === "u") {
            v += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
            i += 6;
          } else {
            v += n;
            i += 2;
          }
        } else {
          v += src[i++];
        }
      }
      i++;
      // Adjacent strings join ("a" "b"): nothing but whitespace makes no token.
      const prev = out[out.length - 1];
      if (prev?.t === "str") prev.v += v;
      else out.push({ t: "str", v, line });
    } else if (/[A-Za-z_]/.test(c) || (c === "." && /[A-Za-z_]/.test(src[i + 1] ?? ""))) {
      const m = /\.?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/y;
      m.lastIndex = i;
      const r = m.exec(src)!;
      out.push({ t: "id", v: r[0], line });
      i += r[0].length;
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      num.lastIndex = i;
      const r = num.exec(src)!;
      out.push({ t: "num", v: r[0], line });
      i += r[0].length;
    } else {
      out.push({ t: "sym", v: c, line });
      i++;
    }
  }
  return out;
}

/** Field name → map entry message name, as protoc does (foo_bar → FooBarEntry). */
function entryName(field: string): string {
  let out = "";
  let up = true;
  for (const ch of field) {
    if (ch === "_") up = true;
    else {
      out += up ? ch.toUpperCase() : ch;
      up = false;
    }
  }
  return out + "Entry";
}

/** protoc's default JSON name: foo_bar_baz → fooBarBaz. */
export function jsonNameOf(name: string): string {
  let out = "";
  let up = false;
  for (const ch of name) {
    if (ch === "_") up = true;
    else {
      out += up ? ch.toUpperCase() : ch;
      up = false;
    }
  }
  return out;
}

function parseIntLit(s: string): number {
  const neg = s.startsWith("-");
  const b = neg ? s.slice(1) : s;
  const v = /^0[xX]/.test(b) ? parseInt(b, 16) : /^0[0-7]+$/.test(b) ? parseInt(b, 8) : Number(b);
  return neg ? -v : v;
}

/** Parse one .proto file. `name` is the path other files import it by. */
export function parseProto(src: string, name: string): RawFile {
  const toks = tokenize(src);
  let p = 0;
  const file: RawFile = { name, package: "", syntax: "proto2", deps: [], messages: [], enums: [], services: [] };
  const where = () => `${name}, line ${(toks[p] ?? toks[toks.length - 1])?.line ?? 1}`;
  const fail = (msg: string): never => {
    throw new Error(`${where()}: ${msg}`);
  };
  const peek = (o = 0) => toks[p + o];
  const next = () => toks[p++] ?? fail("the file ends too early (a } or ; is missing).");
  const isSym = (v: string, o = 0) => peek(o)?.t === "sym" && peek(o)!.v === v;
  const isId = (v: string, o = 0) => peek(o)?.t === "id" && peek(o)!.v === v;
  const expect = (v: string) => {
    const t = next();
    if (t.v !== v) fail(`expected "${v}" but found "${t.v}".`);
  };
  const ident = () => {
    const t = next();
    if (t.t !== "id") fail(`expected a name but found "${t.v}".`);
    return t.v;
  };
  const number = () => {
    let s = "";
    if (isSym("-")) {
      p++;
      s = "-";
    } else if (isSym("+")) p++;
    const t = next();
    if (t.t !== "num") fail(`expected a number but found "${t.v}".`);
    return parseIntLit(s + t.v);
  };
  /** Skip a balanced {…}, […], (…) or <…> group starting at the opener. */
  const skipGroup = () => {
    const open = next().v;
    const close = ({ "{": "}", "[": "]", "(": ")", "<": ">" } as Record<string, string>)[open];
    let depth = 1;
    while (depth > 0) {
      const t = next();
      if (t.t === "sym" && t.v === open) depth++;
      else if (t.t === "sym" && t.v === close) depth--;
    }
  };
  /** Skip to the end of a statement (`;`), stepping over {…} aggregates. */
  const skipStatement = () => {
    while (!isSym(";")) {
      if (isSym("{") || isSym("[") || isSym("(")) skipGroup();
      else next();
    }
    p++;
  };
  /** `[packed = true, json_name = "x", (custom) = {…}]` after a field. */
  const fieldOptions = (f: RawField) => {
    if (!isSym("[")) return;
    p++;
    while (!isSym("]")) {
      // Names come in many shapes: packed, (my.opt).sub, features.(pb.cpp).x.
      let opt = "";
      while (!isSym("=")) {
        if (isSym("]") || isSym(";")) fail(`expected "=" in the field options.`);
        opt += next().v;
      }
      expect("=");
      if (isSym("{")) skipGroup();
      else {
        if (isSym("-") || isSym("+")) p++;
        const v = next();
        if (opt === "packed") f.packed = v.v === "true";
        if (opt === "json_name" && v.t === "str") f.jsonName = v.v;
      }
      if (isSym(",")) p++;
      else if (!isSym("]")) fail(`expected "," or "]" in the field options.`);
    }
    p++;
  };
  const parseEnum = (): RawEnum => {
    const e: RawEnum = { name: ident(), values: [] };
    expect("{");
    while (!isSym("}")) {
      if (isSym(";")) p++;
      else if (isId("option") || isId("reserved")) skipStatement();
      else {
        const vname = ident();
        expect("=");
        const n = number();
        const dummy: RawField = { name: "", number: 0, label: "optional" };
        fieldOptions(dummy);
        expect(";");
        e.values.push({ name: vname, number: n });
      }
    }
    p++;
    return e;
  };
  const parseField = (m: RawMessage, label: RawField["label"], proto3Optional: boolean, oneofIndex?: number) => {
    if (isId("group")) {
      p++;
      const gname = ident();
      expect("=");
      const n = number();
      const f: RawField = { name: gname.toLowerCase(), number: n, label, type: "group", typeName: gname, oneofIndex };
      fieldOptions(f);
      const body = parseMessageBody(gname);
      m.nested.push(body);
      m.fields.push(f);
      return;
    }
    if (isId("map") && isSym("<", 1)) {
      p += 2;
      const k = ident();
      expect(",");
      const v = ident();
      expect(">");
      const fname = ident();
      expect("=");
      const n = number();
      const f: RawField = { name: fname, number: n, label: "repeated", type: "message", typeName: entryName(fname), oneofIndex };
      fieldOptions(f);
      expect(";");
      const vf: RawField = { name: "value", number: 2, label: "optional" };
      if (SCALARS.has(v)) vf.type = v as Scalar;
      else vf.typeName = v;
      m.nested.push({ name: entryName(fname), fields: [{ name: "key", number: 1, label: "optional", type: k as Scalar }, vf], nested: [], enums: [], oneofs: [], mapEntry: true });
      m.fields.push(f);
      return;
    }
    const type = ident();
    const fname = ident();
    expect("=");
    const n = number();
    const f: RawField = { name: fname, number: n, label, oneofIndex };
    if (proto3Optional) f.proto3Optional = true;
    if (SCALARS.has(type)) f.type = type as Scalar;
    else f.typeName = type;
    fieldOptions(f);
    expect(";");
    m.fields.push(f);
  };
  const parseMessageBody = (mname: string): RawMessage => {
    const m: RawMessage = { name: mname, fields: [], nested: [], enums: [], oneofs: [] };
    expect("{");
    while (!isSym("}")) {
      const t = peek() ?? fail("a message isn't closed with }.");
      if (t.t === "sym" && t.v === ";") p++;
      else if (isId("message")) {
        p++;
        m.nested.push(parseMessageBody(ident()));
      } else if (isId("enum") && peek(1)?.t === "id" && isSym("{", 2)) {
        p++;
        m.enums.push(parseEnum());
      } else if (isId("option") || isId("reserved") || (isId("extensions") && peek(1)?.t === "num")) skipStatement();
      else if (isId("extend") && peek(1)?.t === "id" && isSym("{", 2)) {
        p += 2;
        skipGroup();
      } else if (isId("oneof") && peek(1)?.t === "id" && isSym("{", 2)) {
        p++;
        const idx = m.oneofs.push(ident()) - 1;
        expect("{");
        while (!isSym("}")) {
          if (isSym(";")) p++;
          else if (isId("option")) skipStatement();
          else parseField(m, "optional", false, idx);
        }
        p++;
      } else if (isId("optional") || isId("required") || isId("repeated")) {
        const label = next().v as RawField["label"];
        parseField(m, label, label === "optional" && file.syntax === "proto3");
      } else parseField(m, "optional", false);
    }
    p++;
    return m;
  };
  const parseService = (): RawService => {
    const s: RawService = { name: ident(), methods: [] };
    expect("{");
    while (!isSym("}")) {
      if (isSym(";")) p++;
      else if (isId("option")) skipStatement();
      else if (isId("rpc")) {
        p++;
        const mname = ident();
        const side = () => {
          expect("(");
          let stream = false;
          if (isId("stream") && !isSym(")", 1)) {
            p++;
            stream = true;
          }
          const type = ident();
          expect(")");
          return { stream, type };
        };
        const req = side();
        if (!isId("returns")) fail(`expected "returns" after the request type of ${mname}.`);
        p++;
        const res = side();
        if (isSym("{")) {
          skipGroup();
          if (isSym(";")) p++;
        } else expect(";");
        s.methods.push({ name: mname, input: req.type, output: res.type, clientStreaming: req.stream, serverStreaming: res.stream });
      } else fail(`unexpected "${peek()!.v}" in service ${s.name}.`);
    }
    p++;
    return s;
  };

  while (p < toks.length) {
    const t = peek()!;
    if (t.t === "sym" && t.v === ";") p++;
    else if (isId("syntax")) {
      p++;
      expect("=");
      const v = next().v;
      file.syntax = v === "proto3" ? "proto3" : "proto2";
      expect(";");
    } else if (isId("edition")) {
      p++;
      expect("=");
      next();
      file.syntax = "editions";
      expect(";");
    } else if (isId("package")) {
      p++;
      file.package = ident();
      expect(";");
    } else if (isId("import")) {
      p++;
      if (isId("public") || isId("weak")) p++;
      const dep = next();
      if (dep.t !== "str") fail("expected the imported file name in quotes.");
      file.deps.push(dep.v);
      expect(";");
    } else if (isId("option")) skipStatement();
    else if (isId("message")) {
      p++;
      file.messages.push(parseMessageBody(ident()));
    } else if (isId("enum")) {
      p++;
      file.enums.push(parseEnum());
    } else if (isId("service")) {
      p++;
      file.services.push(parseService());
    } else if (isId("extend")) {
      p += 2;
      skipGroup();
    } else fail(`unexpected "${t.v}".`);
  }
  return file;
}

// ---------------------------------------------------------------------------
// Well-known types (google/protobuf/*.proto), always available.
// ---------------------------------------------------------------------------

const WKT_SOURCES: Record<string, string> = {
  "google/protobuf/timestamp.proto": `syntax = "proto3"; package google.protobuf; message Timestamp { int64 seconds = 1; int32 nanos = 2; }`,
  "google/protobuf/duration.proto": `syntax = "proto3"; package google.protobuf; message Duration { int64 seconds = 1; int32 nanos = 2; }`,
  "google/protobuf/empty.proto": `syntax = "proto3"; package google.protobuf; message Empty {}`,
  "google/protobuf/field_mask.proto": `syntax = "proto3"; package google.protobuf; message FieldMask { repeated string paths = 1; }`,
  "google/protobuf/any.proto": `syntax = "proto3"; package google.protobuf; message Any { string type_url = 1; bytes value = 2; }`,
  "google/protobuf/struct.proto": `syntax = "proto3"; package google.protobuf;
    message Struct { map<string, Value> fields = 1; }
    message Value { oneof kind { NullValue null_value = 1; double number_value = 2; string string_value = 3; bool bool_value = 4; Struct struct_value = 5; ListValue list_value = 6; } }
    enum NullValue { NULL_VALUE = 0; }
    message ListValue { repeated Value values = 1; }`,
  "google/protobuf/wrappers.proto": `syntax = "proto3"; package google.protobuf;
    message DoubleValue { double value = 1; } message FloatValue { float value = 1; }
    message Int64Value { int64 value = 1; } message UInt64Value { uint64 value = 1; }
    message Int32Value { int32 value = 1; } message UInt32Value { uint32 value = 1; }
    message BoolValue { bool value = 1; } message StringValue { string value = 1; } message BytesValue { bytes value = 1; }`,
};
let wktFiles: RawFile[] | null = null;
export function wellKnownFiles(): RawFile[] {
  return (wktFiles ??= Object.entries(WKT_SOURCES).map(([n, s]) => parseProto(s, n)));
}
export const isWellKnownFile = (name: string) => name in WKT_SOURCES || name.startsWith("google/protobuf/");

// ---------------------------------------------------------------------------
// Resolve names into a schema.
// ---------------------------------------------------------------------------

const PACKABLE = (t: FieldType) => t !== "string" && t !== "bytes" && t !== "message" && t !== "group";

/** Build a schema from parsed files (the well-known types are added). Files
 *  given later replace earlier ones with the same name. */
export function buildSchema(input: RawFile[]): Schema {
  const byName = new Map<string, RawFile>();
  for (const f of wellKnownFiles()) byName.set(f.name, f);
  for (const f of input) byName.set(f.name, f);
  const files = [...byName.values()];
  const rawMsgs = new Map<string, { m: RawMessage; scope: string; syntax: RawFile["syntax"] }>();
  const rawEnums = new Map<string, RawEnum>();
  const reg = (ms: RawMessage[], es: RawEnum[], scope: string, syntax: RawFile["syntax"]) => {
    for (const e of es) rawEnums.set(scope ? `${scope}.${e.name}` : e.name, e);
    for (const m of ms) {
      const full = scope ? `${scope}.${m.name}` : m.name;
      rawMsgs.set(full, { m, scope: full, syntax });
      reg(m.nested, m.enums, full, syntax);
    }
  };
  for (const f of files) reg(f.messages, f.enums, f.package, f.syntax);

  const resolve = (ref: string, scope: string, what: string): string => {
    if (ref.startsWith(".")) {
      const full = ref.slice(1);
      if (rawMsgs.has(full) || rawEnums.has(full)) return full;
    } else {
      const parts = scope ? scope.split(".") : [];
      for (let i = parts.length; i >= 0; i--) {
        const cand = [...parts.slice(0, i), ref].join(".");
        if (rawMsgs.has(cand) || rawEnums.has(cand)) return cand;
      }
    }
    const missing = files.flatMap((f) => f.deps.filter((d) => !byName.has(d)).map((d) => `${f.name} imports ${d}`));
    throw new Error(
      `Unknown type "${ref.replace(/^\./, "")}" (used by ${what}).` +
        (missing.length ? ` Missing files: ${[...new Set(missing)].slice(0, 3).join("; ")} — add them too.` : ""),
    );
  };

  const schema: Schema = { messages: new Map(), enums: new Map(), services: [], files: files.filter((f) => !isWellKnownFile(f.name)).map((f) => f.name) };
  for (const [full, e] of rawEnums) schema.enums.set(full, { fullName: full, values: e.values });
  for (const [full, { m, syntax }] of rawMsgs) {
    // Synthetic oneofs of proto3 `optional` fields aren't real choices.
    const realOneof = (idx?: number) => {
      if (idx === undefined) return undefined;
      const members = m.fields.filter((f) => f.oneofIndex === idx);
      if (members.length === 1 && members[0].proto3Optional) return undefined;
      return m.oneofs[idx];
    };
    const fields: Field[] = m.fields.map((rf) => {
      let type = rf.type;
      let typeName: string | undefined;
      if (rf.typeName && (!type || type === "message" || type === "enum" || type === "group")) {
        typeName = resolve(rf.typeName, full, `${full}.${rf.name}`);
        if (!type || type === "message" || type === "enum") type = rawMsgs.has(typeName) ? "message" : "enum";
      }
      if (!type) throw new Error(`The field ${full}.${rf.name} has no type.`);
      const repeated = rf.label === "repeated";
      const oneof = realOneof(rf.oneofIndex);
      const presence =
        !repeated && (type === "message" || type === "group" || !!oneof || !!rf.proto3Optional || syntax !== "proto3");
      return {
        name: rf.name,
        jsonName: rf.jsonName || jsonNameOf(rf.name),
        number: rf.number,
        repeated,
        type,
        typeName,
        oneof,
        packed: repeated && PACKABLE(type) && (rf.packed ?? syntax !== "proto2"),
        presence,
      };
    });
    schema.messages.set(full, {
      fullName: full,
      fields,
      byNumber: new Map(fields.map((f) => [f.number, f])),
      byName: new Map(fields.flatMap((f) => [[f.name, f], [f.jsonName, f]] as [string, Field][])),
      oneofs: [...new Set(fields.map((f) => f.oneof).filter((o): o is string => !!o))],
      mapEntry: !!m.mapEntry,
    });
  }
  for (const msg of schema.messages.values()) {
    for (const f of msg.fields) {
      const target = f.type === "message" && f.typeName ? schema.messages.get(f.typeName) : undefined;
      if (f.repeated && target?.mapEntry) {
        const key = target.byNumber.get(1);
        const value = target.byNumber.get(2);
        if (key && value) f.map = { key, value };
      }
    }
  }
  for (const f of files) {
    if (isWellKnownFile(f.name)) continue;
    for (const s of f.services) {
      const full = f.package ? `${f.package}.${s.name}` : s.name;
      schema.services.push({
        fullName: full,
        name: s.name,
        file: f.name,
        methods: s.methods.map((m) => ({
          name: m.name,
          service: full,
          path: `${full}/${m.name}`,
          input: resolve(m.input, f.package, `${full}.${m.name}`),
          output: resolve(m.output, f.package, `${full}.${m.name}`),
          clientStreaming: m.clientStreaming,
          serverStreaming: m.serverStreaming,
        })),
      });
    }
  }
  schema.services.sort((a, b) => a.fullName.localeCompare(b.fullName));
  return schema;
}

/** Parse a set of .proto files (name → text) into a schema. Imports are
 *  matched by path, then by the longest matching path suffix. */
export function schemaFromProtoFiles(files: { name: string; content: string }[]): Schema {
  return buildSchema(rawFilesFromProto(files));
}

/** Parse .proto files, pointing each import at the loaded file it means. */
export function rawFilesFromProto(files: { name: string; content: string }[]): RawFile[] {
  const parsed = files.map((f) => parseProto(f.content, f.name));
  const names = parsed.map((f) => f.name);
  const match = (dep: string): string | undefined => {
    if (names.includes(dep)) return dep;
    const base = dep.split("/").pop()!;
    const cands = names.filter((n) => n === base || n.endsWith("/" + base));
    if (cands.length <= 1) return cands[0];
    return cands.sort((a, b) => suffixLen(b, dep) - suffixLen(a, dep))[0];
  };
  for (const f of parsed) {
    f.deps = f.deps.map((d) => (isWellKnownFile(d) ? d : match(d) ?? d));
  }
  return parsed;
}

function suffixLen(a: string, b: string): number {
  const x = a.split("/").reverse();
  const y = b.split("/").reverse();
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

export function findMethod(schema: Schema, path: string): Method | undefined {
  const p = path.replace(/^\//, "");
  for (const s of schema.services) for (const m of s.methods) if (m.path === p) return m;
  return undefined;
}

// ---------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------

export class Writer {
  private buf = new Uint8Array(64);
  private len = 0;
  private ensure(n: number) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  byte(b: number) {
    this.ensure(1);
    this.buf[this.len++] = b;
  }
  varint(v: number | bigint) {
    if (typeof v === "number" && v >= 0 && v < 0x80000000) {
      while (v > 0x7f) {
        this.byte((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      this.byte(v);
      return;
    }
    let b = BigInt.asUintN(64, BigInt(v));
    while (b > 0x7fn) {
      this.byte(Number(b & 0x7fn) | 0x80);
      b >>= 7n;
    }
    this.byte(Number(b));
  }
  tag(num: number, wt: number) {
    this.varint(num * 8 + wt);
  }
  raw(b: Uint8Array) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  bytes(b: Uint8Array) {
    this.varint(b.length);
    this.raw(b);
  }
  string(s: string) {
    this.bytes(new TextEncoder().encode(s));
  }
  private dv(n: number) {
    this.ensure(n);
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.len, n);
    this.len += n;
    return v;
  }
  fixed32(v: number) {
    this.dv(4).setUint32(0, v >>> 0, true);
  }
  sfixed32(v: number) {
    this.dv(4).setInt32(0, v, true);
  }
  fixed64(v: bigint) {
    this.dv(8).setBigUint64(0, BigInt.asUintN(64, v), true);
  }
  float(v: number) {
    this.dv(4).setFloat32(0, v, true);
  }
  double(v: number) {
    this.dv(8).setFloat64(0, v, true);
  }
  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export class Reader {
  pos: number;
  end: number;
  private view: DataView;
  constructor(public buf: Uint8Array, pos = 0, end = buf.length) {
    this.pos = pos;
    this.end = end;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  private need(n: number) {
    if (this.pos + n > this.end) throw new Error("The message is cut short (truncated protobuf data).");
  }
  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      this.need(1);
      const b = this.buf[this.pos++];
      result |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return BigInt.asUintN(64, result);
      shift += 7n;
    }
    throw new Error("A number in the message is malformed (varint too long).");
  }
  /** A varint that fits a JS number (tags, lengths, int32s). */
  uint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      this.need(1);
      const b = this.buf[this.pos++];
      if (i < 7) result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    throw new Error("A number in the message is malformed (varint too long).");
  }
  fixed32() {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  sfixed32() {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }
  fixed64() {
    this.need(8);
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }
  float() {
    this.need(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }
  double() {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }
  bytes(): Uint8Array {
    const n = this.uint();
    this.need(n);
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
  string(): string {
    return new TextDecoder().decode(this.bytes());
  }
  skip(wt: number, num: number) {
    switch (wt) {
      case 0:
        this.varint();
        return;
      case 1:
        this.need(8);
        this.pos += 8;
        return;
      case 2:
        this.bytes();
        return;
      case 5:
        this.need(4);
        this.pos += 4;
        return;
      case 3:
        for (;;) {
          const t = this.uint();
          if ((t & 7) === 4) {
            if (t >>> 3 !== num) throw new Error("Mismatched group in the message.");
            return;
          }
          this.skip(t & 7, t >>> 3);
        }
      default:
        throw new Error(`The message has an invalid wire type (${wt}).`);
    }
  }
}

// --- base64 ---

export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(s: string): Uint8Array {
  const clean = s.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// JSON → protobuf
// ---------------------------------------------------------------------------

const WT: Record<string, number> = {
  double: 1, fixed64: 1, sfixed64: 1,
  float: 5, fixed32: 5, sfixed32: 5,
  string: 2, bytes: 2, message: 2,
  group: 3,
};
const wireType = (t: FieldType) => WT[t] ?? 0;

const RANGES: Record<string, [bigint, bigint]> = {
  int32: [-(2n ** 31n), 2n ** 31n - 1n], sint32: [-(2n ** 31n), 2n ** 31n - 1n], sfixed32: [-(2n ** 31n), 2n ** 31n - 1n],
  uint32: [0n, 2n ** 32n - 1n], fixed32: [0n, 2n ** 32n - 1n],
  int64: [-(2n ** 63n), 2n ** 63n - 1n], sint64: [-(2n ** 63n), 2n ** 63n - 1n], sfixed64: [-(2n ** 63n), 2n ** 63n - 1n],
  uint64: [0n, 2n ** 64n - 1n], fixed64: [0n, 2n ** 64n - 1n],
};

class EncodeError extends Error {}
const bad = (path: string, msg: string): never => {
  throw new EncodeError(`${path || "message"}: ${msg}`);
};
/** Marks an integer too long for a JS number, kept exact as text by
 *  parseMessageJson (it was a number in the JSON, not a string). */
const BIG = "\u0000int:";
const isBig = (v: unknown): v is string => typeof v === "string" && v.startsWith(BIG);
const show = (v: unknown) =>
  isBig(v) ? v.slice(BIG.length) : typeof v === "string" ? JSON.stringify(v) : v === null ? "null" : Array.isArray(v) ? "an array" : typeof v === "object" ? "an object" : String(v);

function toInt(v: unknown, t: Scalar, path: string): bigint {
  let b: bigint | undefined;
  if (typeof v === "number" && Number.isInteger(v)) b = BigInt(v);
  else if (typeof v === "string" && /^\s*-?\d+\s*$/.test(v)) b = BigInt(v.trim());
  else if (typeof v === "string" && /^\s*-?\d+(\.0*)?(e\+?\d+)?\s*$/i.test(v) && Number.isInteger(Number(v))) b = BigInt(Number(v));
  if (b === undefined) return bad(path, `expected a whole number (${t}), got ${show(v)}.`);
  const [lo, hi] = RANGES[t];
  if (b < lo || b > hi) bad(path, `${b} doesn't fit in ${t} (${lo} to ${hi}).`);
  return b;
}

function toFloat(v: unknown, t: Scalar, path: string): number {
  if (typeof v === "number") return v;
  if (v === "NaN") return NaN;
  if (v === "Infinity") return Infinity;
  if (v === "-Infinity") return -Infinity;
  if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
  return bad(path, `expected a number (${t}), got ${show(v)}.`);
}

function enumNumber(schema: Schema, typeName: string, v: unknown, path: string): number {
  const e = schema.enums.get(typeName);
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string") {
    const hit = e?.values.find((x) => x.name === v);
    if (hit) return hit.number;
    if (/^-?\d+$/.test(v)) return Number(v);
  }
  const names = e?.values.map((x) => x.name) ?? [];
  return bad(path, `${show(v)} isn't a value of ${typeName}${names.length ? ` (use one of ${names.slice(0, 12).join(", ")}${names.length > 12 ? ", …" : ""})` : ""}.`);
}

const isDefault = (f: Field, v: unknown): boolean => {
  if (f.type === "message" || f.type === "group") return false;
  if (typeof v === "boolean") return v === false;
  if (typeof v === "number") return v === 0 && !Object.is(v, -0);
  if (typeof v === "bigint") return v === 0n;
  if (typeof v === "string") return v === "" || (f.type !== "string" && f.type !== "bytes" && (v === "0" || v === "false"));
  return false;
};

function writeScalar(w: Writer, t: FieldType, v: unknown, path: string, schema: Schema, typeName?: string) {
  if (isBig(v)) {
    // A long number: fine for number fields, wrong for text, bytes and bools.
    if (t === "string" || t === "bytes" || t === "bool") return bad(path, `expected ${t === "bool" ? "true or false" : "text in quotes"}, got ${show(v)}.`);
    v = v.slice(BIG.length);
  }
  switch (t) {
    case "double":
      return w.double(toFloat(v, t, path));
    case "float":
      return w.float(toFloat(v, t, path));
    case "int32":
    case "uint32":
    case "int64":
    case "uint64":
      return w.varint(toInt(v, t, path));
    case "sint32": {
      const n = Number(toInt(v, t, path));
      return w.varint(((n << 1) ^ (n >> 31)) >>> 0);
    }
    case "sint64": {
      const n = toInt(v, t, path);
      return w.varint(BigInt.asUintN(64, (n << 1n) ^ (n >> 63n)));
    }
    case "fixed32":
      return w.fixed32(Number(toInt(v, t, path)));
    case "sfixed32":
      return w.sfixed32(Number(toInt(v, t, path)));
    case "fixed64":
    case "sfixed64":
      return w.fixed64(toInt(v, t, path));
    case "bool":
      if (typeof v === "boolean") return w.varint(v ? 1 : 0);
      if (v === "true" || v === "false") return w.varint(v === "true" ? 1 : 0);
      return bad(path, `expected true or false, got ${show(v)}.`);
    case "string":
      if (typeof v !== "string") bad(path, `expected text in quotes, got ${show(v)}.`);
      return w.string(v as string);
    case "bytes":
      if (typeof v !== "string") bad(path, `expected base64 text for bytes, got ${show(v)}.`);
      try {
        return w.bytes(fromBase64(v as string));
      } catch {
        return bad(path, "isn't valid base64.");
      }
    case "enum":
      return w.varint(enumNumber(schema, typeName!, v, path));
  }
}

/** Encode a JSON value (already parsed) as a message of `typeName`. */
export function encodeMessage(schema: Schema, typeName: string, json: unknown, path = ""): Uint8Array {
  const w = new Writer();
  writeMessageBody(w, schema, typeName, json, path);
  return w.finish();
}

function writeMessageBody(w: Writer, schema: Schema, typeName: string, json: unknown, path: string) {
  const type = schema.messages.get(typeName) ?? bad(path, `unknown message type ${typeName}.`);
  const value = WKT_IN[typeName] ? WKT_IN[typeName](json, path, schema) : json;
  if (value === null || value === undefined) return;
  if (typeof value !== "object" || Array.isArray(value)) bad(path, `expected an object for ${typeName}, got ${show(value)}.`);
  const seenOneof = new Map<string, string>();
  const present: [Field, unknown, string][] = [];
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const fpath = path ? `${path}.${key}` : key;
    const f = type.byName.get(key);
    if (!f) {
      const names = type.fields.map((x) => x.name);
      bad(fpath, `${typeName} has no field "${key}"${names.length ? ` (fields: ${names.slice(0, 15).join(", ")}${names.length > 15 ? ", …" : ""})` : " (it has no fields)"}.`);
      return;
    }
    if (v === null && !(f.type === "message" && f.typeName === "google.protobuf.Value")) continue;
    // The example's {"@type": ""} placeholder means the Any isn't set.
    if (f.typeName === "google.protobuf.Any" && !f.repeated && isEmptyAny(v)) continue;
    if (f.oneof) {
      const other = seenOneof.get(f.oneof);
      if (other) bad(fpath, `only one of ${other} and ${f.name} can be set (they're in oneof ${f.oneof}).`);
      seenOneof.set(f.oneof, f.name);
    }
    present.push([f, v, fpath]);
  }
  // Field-number order: the canonical encoding.
  present.sort((a, b) => a[0].number - b[0].number);
  for (const [f, v, fpath] of present) writeField(w, schema, f, v, fpath);
}

function writeField(w: Writer, schema: Schema, f: Field, v: unknown, path: string) {
  if (f.map) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) bad(path, `expected an object (a map), got ${show(v)}.`);
    for (const [k, mv] of Object.entries(v as Record<string, unknown>)) {
      const e = new Writer();
      const kpath = `${path}[${JSON.stringify(k)}]`;
      const kv: unknown = f.map.key.type === "bool" ? (k === "true" ? true : k === "false" ? false : bad(kpath, "map keys of type bool must be \"true\" or \"false\".")) : k;
      e.tag(1, wireType(f.map.key.type));
      writeScalar(e, f.map.key.type, kv, kpath, schema);
      if (mv !== null || f.map.value.typeName === "google.protobuf.Value") writeSingle(e, schema, f.map.value, mv, kpath);
      w.tag(f.number, 2);
      w.bytes(e.finish());
    }
    return;
  }
  if (f.repeated) {
    if (!Array.isArray(v)) bad(path, `expected a list [ … ], got ${show(v)}.`);
    const arr = v as unknown[];
    if (f.packed && arr.length) {
      const p = new Writer();
      arr.forEach((x, i) => writeScalar(p, f.type, x, `${path}[${i}]`, schema, f.typeName));
      w.tag(f.number, 2);
      w.bytes(p.finish());
    } else arr.forEach((x, i) => writeSingle(w, schema, f, x, `${path}[${i}]`));
    return;
  }
  if (!f.presence && isDefault(f, v)) return;
  writeSingle(w, schema, f, v, path);
}

function writeSingle(w: Writer, schema: Schema, f: Field, v: unknown, path: string) {
  if (f.type === "message") {
    w.tag(f.number, 2);
    w.bytes(encodeMessage(schema, f.typeName!, v, path));
  } else if (f.type === "group") {
    w.tag(f.number, 3);
    writeMessageBody(w, schema, f.typeName!, v, path);
    w.tag(f.number, 4);
  } else {
    w.tag(f.number, wireType(f.type));
    writeScalar(w, f.type, v, path, schema, f.typeName);
  }
}

// --- Well-known types: JSON forms in. ---

function parseTimestamp(s: string, path: string): { seconds: string; nanos: number } {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/i.exec(s.trim());
  if (!m) return bad(path, `expected a timestamp like "2024-01-31T12:00:00Z", got ${show(s)}.`);
  const ms = Date.parse(`${m[1]}${m[3].toUpperCase()}`);
  if (isNaN(ms)) bad(path, `${show(s)} isn't a valid date.`);
  return { seconds: String(Math.floor(ms / 1000)), nanos: m[2] ? Number(m[2].padEnd(9, "0")) : 0 };
}

function parseDuration(s: string, path: string): { seconds: string; nanos: number } {
  const m = /^(-)?(\d+)(?:\.(\d{1,9}))?s$/.exec(s.trim());
  if (!m) return bad(path, `expected a duration like "1.5s", got ${show(s)}.`);
  const sign = m[1] ? -1 : 1;
  const nanos = m[3] ? Number(m[3].padEnd(9, "0")) : 0;
  return { seconds: (m[1] && m[2] !== "0" ? "-" : "") + m[2], nanos: sign * nanos };
}

const camelToSnake = (s: string) => s.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
const snakeToCamel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

const wrap = (v: unknown) => ({ value: v });
const isEmptyAny = (v: unknown) =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && (v as Record<string, unknown>)["@type"] === "";
const WKT_IN: Record<string, (v: unknown, path: string, schema: Schema) => unknown> = {
  "google.protobuf.Timestamp": (v, path) => (typeof v === "string" ? parseTimestamp(isBig(v) ? v.slice(BIG.length) : v, path) : v),
  "google.protobuf.Duration": (v, path) => (typeof v === "string" ? parseDuration(isBig(v) ? v.slice(BIG.length) : v, path) : v),
  "google.protobuf.FieldMask": (v) => (typeof v === "string" ? { paths: v.split(",").map((x) => x.trim()).filter(Boolean).map(camelToSnake) } : v),
  "google.protobuf.Struct": (v, path) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) bad(path, `expected a JSON object, got ${show(v)}.`);
    return { fields: v };
  },
  "google.protobuf.ListValue": (v, path) => {
    if (!Array.isArray(v)) bad(path, `expected a JSON list, got ${show(v)}.`);
    return { values: v };
  },
  "google.protobuf.Value": (v) => {
    if (v === null || v === undefined) return { null_value: 0 };
    if (typeof v === "number") return { number_value: v };
    if (isBig(v)) return { number_value: Number(v.slice(BIG.length)) };
    if (typeof v === "string") return { string_value: v };
    if (typeof v === "boolean") return { bool_value: v };
    if (Array.isArray(v)) return { list_value: v };
    return { struct_value: v };
  },
  "google.protobuf.Any": (v, path, schema) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return bad(path, `expected an object with "@type", got ${show(v)}.`);
    const { "@type": url, ...rest } = v as Record<string, unknown>;
    if (typeof url !== "string" || !url) return bad(path, `an Any needs "@type", like "type.googleapis.com/package.Message".`);
    const inner = url.slice(url.lastIndexOf("/") + 1);
    if (!schema.messages.has(inner)) bad(path, `the "@type" ${inner} isn't in the loaded schema.`);
    const body = WKT_IN[inner] ? rest.value : rest;
    return { type_url: url, value: toBase64(encodeMessage(schema, inner, body, path)) };
  },
};
for (const t of ["Double", "Float", "Int64", "UInt64", "Int32", "UInt32", "Bool", "String", "Bytes"]) {
  WKT_IN[`google.protobuf.${t}Value`] = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : wrap(v));
}

/** Parse the message text: JSON, with long integers kept exact (quoted
 *  before JSON.parse would round them). Empty means {}. */
export function parseMessageJson(text: string): unknown {
  if (!text.trim()) return {};
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (/[-0-9]/.test(c)) {
      const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
      const tok = m ? m[0] : c;
      out += !m?.[1] && !m?.[2] && tok.replace("-", "").length > 15 ? JSON.stringify(BIG + tok) : tok;
      i += tok.length;
    } else {
      out += c;
      i++;
    }
  }
  try {
    return JSON.parse(out);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`The message isn't valid JSON: ${msg}`);
  }
}

/** Pretty-print message JSON, keeping long integers exactly as written. */
export function formatMessageJson(text: string): string {
  return JSON.stringify(parseMessageJson(text), null, 2).replace(/"\\u0000int:(-?\d+)"/g, "$1");
}

/** Message JSON on one line (for a command line), numbers untouched. */
export function minifyJson(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (!/\s/.test(c)) out += c;
  }
  return out;
}

// ---------------------------------------------------------------------------
// protobuf → JSON
// ---------------------------------------------------------------------------

function shortFloat(v: number): number {
  for (let p = 1; p <= 9; p++) {
    const s = Number(v.toPrecision(p));
    if (Math.fround(s) === v) return s;
  }
  return v;
}

function jsonFloat(v: number): number | string {
  if (isNaN(v)) return "NaN";
  if (v === Infinity) return "Infinity";
  if (v === -Infinity) return "-Infinity";
  return v;
}

function readScalar(r: Reader, t: FieldType, schema: Schema, typeName?: string): unknown {
  switch (t) {
    case "double":
      return jsonFloat(r.double());
    case "float": {
      const v = r.float();
      return jsonFloat(isFinite(v) ? shortFloat(v) : v);
    }
    case "int32":
      return Number(BigInt.asIntN(32, r.varint()));
    case "uint32":
      return Number(BigInt.asUintN(32, r.varint()));
    case "int64":
      return BigInt.asIntN(64, r.varint()).toString();
    case "uint64":
      return r.varint().toString();
    case "sint32": {
      const n = Number(BigInt.asUintN(32, r.varint()));
      return (n >>> 1) ^ -(n & 1);
    }
    case "sint64": {
      const n = r.varint();
      return ((n >> 1n) ^ -(n & 1n)).toString();
    }
    case "fixed32":
      return r.fixed32();
    case "sfixed32":
      return r.sfixed32();
    case "fixed64":
      return r.fixed64().toString();
    case "sfixed64":
      return BigInt.asIntN(64, r.fixed64()).toString();
    case "bool":
      return r.varint() !== 0n;
    case "string":
      return r.string();
    case "bytes":
      return toBase64(r.bytes());
    case "enum": {
      const n = Number(BigInt.asIntN(32, r.varint()));
      return schema.enums.get(typeName!)?.values.find((x) => x.number === n)?.name ?? n;
    }
  }
  return undefined;
}

function defaultValue(f: Field, schema: Schema): unknown {
  switch (f.type) {
    case "string":
    case "bytes":
      return "";
    case "bool":
      return false;
    case "enum":
      return schema.enums.get(f.typeName!)?.values.find((x) => x.number === 0)?.name ?? 0;
    default:
      return LONG.has(f.type) ? "0" : 0;
  }
}

export interface DecodeOptions {
  /** Show proto3 fields that hold their default value (default true). */
  emitDefaults?: boolean;
}

/** Decode protobuf bytes as `typeName` into JSON. */
export function decodeMessage(schema: Schema, typeName: string, bytes: Uint8Array, opts: DecodeOptions = {}): unknown {
  const r = new Reader(bytes);
  return readMessage(r, schema, typeName, opts, -1);
}

function readMessage(r: Reader, schema: Schema, typeName: string, opts: DecodeOptions, groupNum: number): unknown {
  const type = schema.messages.get(typeName);
  if (!type) throw new Error(`Unknown message type ${typeName}.`);
  const out: Record<string, unknown> = {};
  // Occurrences of a singular message field merge: decode their bytes together at the end.
  const parts = new Map<Field, Uint8Array[]>();
  while (r.pos < r.end) {
    const tag = r.uint();
    const num = Math.floor(tag / 8);
    const wt = tag & 7;
    if (wt === 4) {
      if (num !== groupNum) throw new Error("Mismatched group in the message.");
      break;
    }
    const f = type.byNumber.get(num);
    if (!f) {
      r.skip(wt, num);
      continue;
    }
    if (f.map) {
      const er = new Reader(r.bytes());
      let k: unknown = defaultValue(f.map.key, schema);
      let v: unknown = f.map.value.type === "message" ? (WKT_OUT[f.map.value.typeName!] ? null : {}) : defaultValue(f.map.value, schema);
      while (er.pos < er.end) {
        const t = er.uint();
        if (t >>> 3 === 1) k = readScalar(er, f.map.key.type, schema);
        else if (t >>> 3 === 2) v = readValue(er, f.map.value, t & 7, schema, opts);
        else er.skip(t & 7, t >>> 3);
      }
      const m = (out[f.name] ??= {}) as Record<string, unknown>;
      m[String(k)] = v;
      continue;
    }
    if (f.repeated) {
      const arr = (out[f.name] ??= []) as unknown[];
      if (wt === 2 && PACKABLE(f.type)) {
        const b = r.bytes();
        const pr = new Reader(b);
        while (pr.pos < pr.end) arr.push(readScalar(pr, f.type, schema, f.typeName));
      } else arr.push(readValue(r, f, wt, schema, opts));
      continue;
    }
    if (f.oneof) for (const o of type.fields) if (o.oneof === f.oneof && o !== f) delete out[o.name];
    if (f.type === "message" && wt === 2) {
      const list = parts.get(f) ?? [];
      list.push(r.bytes());
      parts.set(f, list);
      out[f.name] = undefined; // decoded below (unless a later oneof member replaces it)
      continue;
    }
    out[f.name] = readValue(r, f, wt, schema, opts);
  }
  for (const [f, chunks] of parts) {
    if (!(f.name in out)) continue;
    const bytes = chunks.length === 1 ? chunks[0] : concatBytes(chunks);
    out[f.name] = readMessage(new Reader(bytes), schema, f.typeName!, opts, -1);
  }
  const raw: Record<string, unknown> = {};
  for (const f of type.fields) {
    if (f.name in out) raw[f.name] = out[f.name];
    else if (opts.emitDefaults === false) continue; // only what was on the wire
    else if (f.map) raw[f.name] = {};
    else if (f.repeated) raw[f.name] = [];
    else if (!f.presence) raw[f.name] = defaultValue(f, schema);
  }
  return WKT_OUT[typeName] ? WKT_OUT[typeName](raw, schema, opts) : raw;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function readValue(r: Reader, f: Field, wt: number, schema: Schema, opts: DecodeOptions): unknown {
  if (f.type === "message") {
    const b = r.bytes();
    return readMessage(new Reader(b), schema, f.typeName!, opts, -1);
  }
  if (f.type === "group") return readMessage(r, schema, f.typeName!, opts, f.number);
  if (wt !== wireType(f.type)) {
    r.skip(wt, f.number);
    return defaultValue(f, schema);
  }
  return readScalar(r, f.type, schema, f.typeName);
}

// --- Well-known types: JSON forms out. ---

function fmtNanos(n: number): string {
  if (!n) return "";
  const s = String(Math.abs(n)).padStart(9, "0");
  return "." + (s.endsWith("000000") ? s.slice(0, 3) : s.endsWith("000") ? s.slice(0, 6) : s);
}

const WKT_OUT: Record<string, (raw: Record<string, unknown>, schema: Schema, opts: DecodeOptions) => unknown> = {
  "google.protobuf.Timestamp": (raw) => {
    const secs = Number(raw.seconds ?? 0);
    const d = new Date(secs * 1000);
    if (isNaN(d.getTime())) return raw;
    return d.toISOString().replace(/\.\d{3}Z$/, "") + fmtNanos(Number(raw.nanos ?? 0)) + "Z";
  },
  "google.protobuf.Duration": (raw) => {
    const s = String(raw.seconds ?? "0");
    const n = Number(raw.nanos ?? 0);
    const neg = s.startsWith("-") || n < 0;
    return `${neg ? "-" : ""}${s.replace("-", "")}${fmtNanos(n)}s`;
  },
  "google.protobuf.FieldMask": (raw) => ((raw.paths as string[]) ?? []).map(snakeToCamel).join(","),
  "google.protobuf.Struct": (raw) => raw.fields ?? {},
  "google.protobuf.ListValue": (raw) => raw.values ?? [],
  "google.protobuf.Value": (raw) => {
    for (const k of ["number_value", "string_value", "bool_value", "struct_value", "list_value"]) if (k in raw) return raw[k];
    return null;
  },
  "google.protobuf.Empty": () => ({}),
  "google.protobuf.Any": (raw, schema, opts) => {
    const url = String(raw.type_url ?? "");
    const inner = url.slice(url.lastIndexOf("/") + 1);
    if (!url) return {};
    if (!schema.messages.has(inner)) return { "@type": url, value: raw.value };
    const v = decodeMessage(schema, inner, fromBase64(String(raw.value ?? "")), opts);
    return WKT_OUT[inner] ? { "@type": url, value: v } : { "@type": url, ...(v as object) };
  },
};
const WRAPPER_DEFAULT: Record<string, unknown> = { Int64: "0", UInt64: "0", Bool: false, String: "", Bytes: "" };
for (const t of ["Double", "Float", "Int64", "UInt64", "Int32", "UInt32", "Bool", "String", "Bytes"]) {
  // A set wrapper holding its default has no "value" on the wire; it's still set.
  WKT_OUT[`google.protobuf.${t}Value`] = (raw) => raw.value ?? WRAPPER_DEFAULT[t] ?? 0;
}

// ---------------------------------------------------------------------------
// Example messages and readable definitions
// ---------------------------------------------------------------------------

function sampleScalar(f: Field, schema: Schema): unknown {
  if (f.type === "enum") return schema.enums.get(f.typeName!)?.values[0]?.name ?? 0;
  return defaultValue(f, schema);
}

const WKT_SAMPLE: Record<string, () => unknown> = {
  "google.protobuf.Timestamp": () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  "google.protobuf.Duration": () => "1s",
  "google.protobuf.FieldMask": () => "",
  "google.protobuf.Struct": () => ({}),
  "google.protobuf.ListValue": () => [],
  "google.protobuf.Value": () => null,
  "google.protobuf.Empty": () => ({}),
  "google.protobuf.Any": () => ({ "@type": "" }),
  "google.protobuf.DoubleValue": () => 0,
  "google.protobuf.FloatValue": () => 0,
  "google.protobuf.Int64Value": () => "0",
  "google.protobuf.UInt64Value": () => "0",
  "google.protobuf.Int32Value": () => 0,
  "google.protobuf.UInt32Value": () => 0,
  "google.protobuf.BoolValue": () => false,
  "google.protobuf.StringValue": () => "",
  "google.protobuf.BytesValue": () => "",
};

/** An example message with every field (one member per oneof). */
export function sampleMessage(schema: Schema, typeName: string, stack: string[] = []): unknown {
  if (WKT_SAMPLE[typeName]) return WKT_SAMPLE[typeName]();
  const type = schema.messages.get(typeName);
  if (!type || stack.includes(typeName) || stack.length > 6) return {};
  const out: Record<string, unknown> = {};
  const usedOneofs = new Set<string>();
  for (const f of type.fields) {
    if (f.oneof) {
      if (usedOneofs.has(f.oneof)) continue;
      usedOneofs.add(f.oneof);
    }
    const one = (ff: Field): unknown =>
      ff.type === "message" || ff.type === "group" ? sampleMessage(schema, ff.typeName!, [...stack, typeName]) : sampleScalar(ff, schema);
    if (f.map) out[f.name] = { [f.map.key.type === "bool" ? "true" : LONG.has(f.map.key.type) || f.map.key.type !== "string" ? "0" : "key"]: one(f.map.value) };
    else if (f.repeated) {
      // A message that repeats itself would recurse forever: leave the list empty.
      out[f.name] = f.typeName && stack.includes(f.typeName) ? [] : [one(f)];
    } else if ((f.type === "message" || f.type === "group") && (stack.includes(f.typeName!) || f.typeName === typeName)) continue;
    else out[f.name] = one(f);
  }
  return out;
}

function typeLabel(f: Field): string {
  if (f.map) return `map<${typeLabel(f.map.key)}, ${typeLabel(f.map.value)}>`;
  return f.typeName ?? f.type;
}

/** A .proto-style outline of a message and the messages/enums it uses. */
export function describeMessage(schema: Schema, typeName: string): string {
  const lines: string[] = [];
  const done = new Set<string>();
  const queue = [typeName];
  while (queue.length && done.size < 25) {
    const t = queue.shift()!;
    if (done.has(t)) continue;
    done.add(t);
    const e = schema.enums.get(t);
    if (e) {
      lines.push(`enum ${t} {`, ...e.values.map((v) => `  ${v.name} = ${v.number};`), "}", "");
      continue;
    }
    const m = schema.messages.get(t);
    if (!m) continue;
    if (WKT_SAMPLE[t]) {
      lines.push(`// ${t}: written in JSON as ${JSON.stringify(WKT_SAMPLE[t]())}`, "");
      continue;
    }
    lines.push(`message ${t} {`);
    const oneofDone = new Set<string>();
    for (const f of m.fields) {
      if (f.oneof && !oneofDone.has(f.oneof)) {
        oneofDone.add(f.oneof);
        const members = m.fields.filter((x) => x.oneof === f.oneof).map((x) => x.name);
        lines.push(`  // oneof ${f.oneof}: set only one of ${members.join(", ")}`);
      }
      const label = f.map ? "" : f.repeated ? "repeated " : f.presence && f.type !== "message" && !f.oneof ? "optional " : "";
      lines.push(`  ${label}${typeLabel(f)} ${f.name} = ${f.number};`);
      for (const n of [f.typeName, f.map?.value.typeName]) if (n && !done.has(n) && !schema.messages.get(n)?.mapEntry) queue.push(n);
    }
    lines.push("}", "");
  }
  return lines.join("\n").trim();
}
