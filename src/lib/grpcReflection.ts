// gRPC server reflection: ask a server which services it has and for the
// FileDescriptorProtos that define them, then build a schema from those.

import { Reader, Writer, buildSchema, isWellKnownFile, type FieldType, type RawEnum, type RawField, type RawFile, type RawMessage, type RawService, type Schema } from "./protobuf";

export const REFLECTION_V1 = "grpc.reflection.v1.ServerReflection/ServerReflectionInfo";
export const REFLECTION_V1ALPHA = "grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo";

/** One reflection request: field 3 file_by_filename, 4 file_containing_symbol, 7 list_services. */
export function reflectionRequest(kind: "list" | "symbol" | "file", value = "*"): Uint8Array {
  const w = new Writer();
  w.tag(kind === "list" ? 7 : kind === "symbol" ? 4 : 3, 2);
  w.string(value);
  return w.finish();
}

export interface ReflectionReply {
  services?: string[];
  files?: Uint8Array[];
  error?: { code: number; message: string };
}

/** Decode a ServerReflectionResponse. */
export function reflectionReply(b: Uint8Array): ReflectionReply {
  const r = new Reader(b);
  const out: ReflectionReply = {};
  while (r.pos < r.end) {
    const t = r.uint();
    const num = t >>> 3;
    if (num === 4 && (t & 7) === 2) {
      // FileDescriptorResponse { repeated bytes file_descriptor_proto = 1; }
      const fr = new Reader(r.bytes());
      out.files ??= [];
      while (fr.pos < fr.end) {
        const ft = fr.uint();
        if (ft >>> 3 === 1) out.files.push(fr.bytes().slice());
        else fr.skip(ft & 7, ft >>> 3);
      }
    } else if (num === 6 && (t & 7) === 2) {
      // ListServiceResponse { repeated ServiceResponse service = 1; } ServiceResponse { string name = 1; }
      const lr = new Reader(r.bytes());
      out.services ??= [];
      while (lr.pos < lr.end) {
        const lt = lr.uint();
        if (lt >>> 3 !== 1) {
          lr.skip(lt & 7, lt >>> 3);
          continue;
        }
        const sr = new Reader(lr.bytes());
        while (sr.pos < sr.end) {
          const st = sr.uint();
          if (st >>> 3 === 1) out.services.push(sr.string());
          else sr.skip(st & 7, st >>> 3);
        }
      }
    } else if (num === 7 && (t & 7) === 2) {
      const er = new Reader(r.bytes());
      const err = { code: 0, message: "" };
      while (er.pos < er.end) {
        const et = er.uint();
        if (et >>> 3 === 1) err.code = Number(er.varint());
        else if (et >>> 3 === 2) err.message = er.string();
        else er.skip(et & 7, et >>> 3);
      }
      out.error = err;
    } else r.skip(t & 7, num);
  }
  return out;
}

// --- FileDescriptorProto → RawFile ---

const TYPES: Record<number, FieldType> = {
  1: "double", 2: "float", 3: "int64", 4: "uint64", 5: "int32", 6: "fixed64", 7: "fixed32", 8: "bool",
  9: "string", 10: "group", 11: "message", 12: "bytes", 13: "uint32", 14: "enum", 15: "sfixed32", 16: "sfixed64", 17: "sint32", 18: "sint64",
};
const LABELS: Record<number, RawField["label"]> = { 1: "optional", 2: "required", 3: "repeated" };

function each(b: Uint8Array, fn: (num: number, wt: number, r: Reader) => void) {
  const r = new Reader(b);
  while (r.pos < r.end) {
    const t = r.uint();
    const before = r.pos;
    fn(t >>> 3, t & 7, r);
    if (r.pos === before) r.skip(t & 7, t >>> 3);
  }
}

function decodeEnum(b: Uint8Array): RawEnum {
  const e: RawEnum = { name: "", values: [] };
  each(b, (n, wt, r) => {
    if (n === 1 && wt === 2) e.name = r.string();
    else if (n === 2 && wt === 2) {
      const v = { name: "", number: 0 };
      each(r.bytes(), (vn, vwt, vr) => {
        if (vn === 1 && vwt === 2) v.name = vr.string();
        else if (vn === 2 && vwt === 0) v.number = Number(BigInt.asIntN(32, vr.varint()));
      });
      e.values.push(v);
    }
  });
  return e;
}

function decodeField(b: Uint8Array): RawField {
  const f: RawField = { name: "", number: 0, label: "optional" };
  each(b, (n, wt, r) => {
    if (n === 1 && wt === 2) f.name = r.string();
    else if (n === 3 && wt === 0) f.number = r.uint();
    else if (n === 4 && wt === 0) f.label = LABELS[r.uint()] ?? "optional";
    else if (n === 5 && wt === 0) f.type = TYPES[r.uint()];
    else if (n === 6 && wt === 2) f.typeName = r.string();
    else if (n === 9 && wt === 0) f.oneofIndex = r.uint();
    else if (n === 10 && wt === 2) f.jsonName = r.string();
    else if (n === 17 && wt === 0) f.proto3Optional = r.uint() !== 0;
    else if (n === 8 && wt === 2) {
      // FieldOptions { bool packed = 2; }
      each(r.bytes(), (on, owt, or) => {
        if (on === 2 && owt === 0) f.packed = or.uint() !== 0;
      });
    }
  });
  return f;
}

function decodeMessage(b: Uint8Array): RawMessage {
  const m: RawMessage = { name: "", fields: [], nested: [], enums: [], oneofs: [] };
  each(b, (n, wt, r) => {
    if (wt !== 2) return;
    if (n === 1) m.name = r.string();
    else if (n === 2) m.fields.push(decodeField(r.bytes()));
    else if (n === 3) m.nested.push(decodeMessage(r.bytes()));
    else if (n === 4) m.enums.push(decodeEnum(r.bytes()));
    else if (n === 8) {
      let name = "";
      each(r.bytes(), (on, owt, or) => {
        if (on === 1 && owt === 2) name = or.string();
      });
      m.oneofs.push(name);
    } else if (n === 7) {
      // MessageOptions { bool map_entry = 7; }
      each(r.bytes(), (on, owt, or) => {
        if (on === 7 && owt === 0) m.mapEntry = or.uint() !== 0;
      });
    }
  });
  return m;
}

function decodeService(b: Uint8Array): RawService {
  const s: RawService = { name: "", methods: [] };
  each(b, (n, wt, r) => {
    if (n === 1 && wt === 2) s.name = r.string();
    else if (n === 2 && wt === 2) {
      const m = { name: "", input: "", output: "", clientStreaming: false, serverStreaming: false };
      each(r.bytes(), (mn, mwt, mr) => {
        if (mn === 1 && mwt === 2) m.name = mr.string();
        else if (mn === 2 && mwt === 2) m.input = mr.string();
        else if (mn === 3 && mwt === 2) m.output = mr.string();
        else if (mn === 5 && mwt === 0) m.clientStreaming = mr.uint() !== 0;
        else if (mn === 6 && mwt === 0) m.serverStreaming = mr.uint() !== 0;
      });
      s.methods.push(m);
    }
  });
  return s;
}

/** Decode a serialized FileDescriptorProto. */
export function decodeFileDescriptor(b: Uint8Array): RawFile {
  const f: RawFile = { name: "", package: "", syntax: "proto2", deps: [], messages: [], enums: [], services: [] };
  each(b, (n, wt, r) => {
    if (wt === 0 && n === 14) {
      r.uint();
      f.syntax = "editions";
      return;
    }
    if (wt !== 2) return;
    if (n === 1) f.name = r.string();
    else if (n === 2) f.package = r.string();
    else if (n === 3) f.deps.push(r.string());
    else if (n === 4) f.messages.push(decodeMessage(r.bytes()));
    else if (n === 5) f.enums.push(decodeEnum(r.bytes()));
    else if (n === 6) f.services.push(decodeService(r.bytes()));
    else if (n === 12) {
      const s = r.string();
      f.syntax = s === "proto3" ? "proto3" : s === "editions" ? "editions" : "proto2";
    }
  });
  return f;
}

/** Decode a FileDescriptorSet (protoc --descriptor_set_out, buf build -o). */
export function decodeDescriptorSet(b: Uint8Array): RawFile[] {
  const files: RawFile[] = [];
  each(b, (n, wt, r) => {
    if (n === 1 && wt === 2) files.push(decodeFileDescriptor(r.bytes()));
  });
  return files;
}

// --- The reflection conversation ---

export interface CallResult {
  messages: Uint8Array[];
  code: number;
  message: string;
}
/** Sends messages on one call to `path` and returns the replies. */
export type Caller = (path: string, messages: Uint8Array[]) => Promise<CallResult>;

const HIDDEN = new Set(["grpc.reflection.v1.ServerReflection", "grpc.reflection.v1alpha.ServerReflection"]);

/** Ask the server for its services and their definitions. */
export async function reflect(call: Caller): Promise<{ schema: Schema; version: "v1" | "v1alpha"; files: Uint8Array[] }> {
  let path = REFLECTION_V1;
  let version: "v1" | "v1alpha" = "v1";
  let res = await call(path, [reflectionRequest("list")]);
  if (res.code === 12) {
    path = REFLECTION_V1ALPHA;
    version = "v1alpha";
    res = await call(path, [reflectionRequest("list")]);
  }
  if (res.code === 12) throw new Error("This server doesn't offer reflection. Import its .proto files instead (Definition tab).");
  if (res.code !== 0) throw new Error(`Reflection failed: ${res.message || `status ${res.code}`}`);
  const services = res.messages.map(reflectionReply).flatMap((r) => r.services ?? []).filter((s) => !HIDDEN.has(s));
  if (!services.length) throw new Error("The server's reflection lists no services.");

  const raw = new Map<string, Uint8Array>();
  const files = new Map<string, RawFile>();
  const take = (replies: Uint8Array[]) => {
    const errors: string[] = [];
    for (const b of replies) {
      const r = reflectionReply(b);
      if (r.error) errors.push(r.error.message || `error ${r.error.code}`);
      for (const fb of r.files ?? []) {
        const f = decodeFileDescriptor(fb);
        if (!files.has(f.name)) {
          files.set(f.name, f);
          raw.set(f.name, fb);
        }
      }
    }
    return errors;
  };
  const first = await call(path, services.map((s) => reflectionRequest("symbol", s)));
  if (first.code !== 0) throw new Error(`Reflection failed: ${first.message || `status ${first.code}`}`);
  const errors = take(first.messages);
  // Fetch imports the server didn't send along (a few rounds at most).
  for (let round = 0; round < 5; round++) {
    const missing = [...new Set([...files.values()].flatMap((f) => f.deps))].filter((d) => !files.has(d) && !isWellKnownFile(d));
    if (!missing.length) break;
    const more = await call(path, missing.map((d) => reflectionRequest("file", d)));
    const before = files.size;
    take(more.messages);
    if (files.size === before) break;
  }
  if (!files.size) throw new Error(`The server didn't send its service definitions${errors.length ? `: ${errors[0]}` : "."}`);
  const schema = buildSchema([...files.values()]);
  schema.services = schema.services.filter((s) => !HIDDEN.has(s.fullName));
  return { schema, version, files: [...raw.values()] };
}
