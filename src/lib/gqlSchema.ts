// GraphQL schema helpers: introspection, schema files, formatting, a query
// builder and the data behind the schema docs panel. Loaded lazily with the
// GraphQL body editor.

import {
  buildClientSchema,
  buildSchema,
  getIntrospectionQuery,
  getNamedType,
  getNullableType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  parse,
  print,
  printSchema,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLSchema,
  type IntrospectionQuery,
} from "graphql";

export type { GraphQLSchema };

export const INTROSPECTION_QUERY = getIntrospectionQuery();

/** Build a schema from an introspection response (`{data:{__schema}}` or `{__schema}`). */
export function schemaFromIntrospection(json: unknown): GraphQLSchema {
  const obj = json as { data?: { __schema?: unknown }; __schema?: unknown; errors?: { message?: string }[] } | null;
  const data = (obj?.data ?? obj) as { __schema?: unknown } | null;
  if (!data || !data.__schema) {
    const msg = obj?.errors?.[0]?.message;
    throw new Error(
      msg
        ? `The server refused introspection: ${msg}`
        : "The response has no schema. Introspection may be turned off on this server — load a schema file instead.",
    );
  }
  return buildClientSchema(data as unknown as IntrospectionQuery);
}

/** A schema file: SDL (`type Query { … }`) or an introspection JSON result. */
export function schemaFromText(text: string): GraphQLSchema {
  const t = text.replace(/^﻿/, "").trim();
  if (!t) throw new Error("The schema file is empty.");
  if (t.startsWith("{")) {
    let json: unknown;
    try {
      json = JSON.parse(t);
    } catch {
      throw new Error("The file looks like JSON but doesn't parse.");
    }
    return schemaFromIntrospection(json);
  }
  try {
    return buildSchema(t);
  } catch (strict) {
    // Federation / custom directives aren't declared in many SDL files.
    try {
      return buildSchema(t, { assumeValidSDL: true });
    } catch {
      throw strict;
    }
  }
}

export const schemaToSdl = (s: GraphQLSchema) => printSchema(s);

/** Replace `{{var}}` with GraphQL names so the text parses; returns a restorer. */
function maskVars(q: string): { text: string; restore: (s: string) => string } {
  const found: string[] = [];
  const text = q.replace(/\{\{[^{}\n]*\}\}/g, (m) => `PULSEVAR${found.push(m) - 1}X`);
  return { text, restore: (s) => s.replace(/PULSEVAR(\d+)X/g, (_, i) => found[Number(i)] ?? _) };
}

/** Pretty-print a query. Throws on a syntax error; refuses when it would drop comments. */
export function formatQuery(q: string): string {
  const noStrings = q.replace(/"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"/g, "");
  if (noStrings.includes("#")) throw new Error("Can't format a query with # comments (formatting would remove them).");
  const { text, restore } = maskVars(q);
  return restore(print(parse(text)));
}

export interface SchemaStats {
  types: number;
  queries: number;
  mutations: number;
  subscriptions: number;
}

export function schemaStats(s: GraphQLSchema): SchemaStats {
  const count = (t: ReturnType<GraphQLSchema["getQueryType"]>) => (t ? Object.keys(t.getFields()).length : 0);
  return {
    types: Object.keys(s.getTypeMap()).filter((n) => !n.startsWith("__")).length,
    queries: count(s.getQueryType()),
    mutations: count(s.getMutationType()),
    subscriptions: count(s.getSubscriptionType()),
  };
}

/** "[User!]!" → "User". */
export const namedTypeName = (t: string) => t.replace(/[[\]!\s]/g, "");

// ---------------------------------------------------------------------------
// Docs panel data

export interface DocArg {
  name: string;
  type: string;
  description: string;
  required: boolean;
  defaultValue: string | null;
}

export interface DocField {
  name: string;
  type: string;
  description: string;
  args: DocArg[];
  deprecated: string | null;
}

export interface DocType {
  name: string;
  kind: "object" | "interface" | "union" | "enum" | "input" | "scalar";
  description: string;
  fields: DocField[];
  /** union members / interface implementations */
  possibleTypes: string[];
  interfaces: string[];
  enumValues: { name: string; description: string; deprecated: string | null }[];
}

const argDoc = (a: GraphQLArgument): DocArg => ({
  name: a.name,
  type: String(a.type),
  description: a.description ?? "",
  required: isNonNullType(a.type) && a.defaultValue === undefined,
  defaultValue: a.defaultValue === undefined ? null : JSON.stringify(a.defaultValue),
});

const fieldDoc = (f: GraphQLField<unknown, unknown>): DocField => ({
  name: f.name,
  type: String(f.type),
  description: f.description ?? "",
  args: f.args.map(argDoc),
  deprecated: f.deprecationReason ?? null,
});

export function typeDoc(s: GraphQLSchema, name: string): DocType | null {
  const t = s.getType(namedTypeName(name));
  if (!t) return null;
  const base = { name: t.name, description: t.description ?? "", fields: [] as DocField[], possibleTypes: [] as string[], interfaces: [] as string[], enumValues: [] as DocType["enumValues"] };
  if (isObjectType(t)) {
    return { ...base, kind: "object", fields: Object.values(t.getFields()).map(fieldDoc), interfaces: t.getInterfaces().map((i) => i.name) };
  }
  if (isInterfaceType(t)) {
    return { ...base, kind: "interface", fields: Object.values(t.getFields()).map(fieldDoc), possibleTypes: s.getPossibleTypes(t).map((p) => p.name) };
  }
  if (isUnionType(t)) return { ...base, kind: "union", possibleTypes: t.getTypes().map((p) => p.name) };
  if (isEnumType(t)) {
    return { ...base, kind: "enum", enumValues: t.getValues().map((v) => ({ name: v.name, description: v.description ?? "", deprecated: v.deprecationReason ?? null })) };
  }
  if (isInputObjectType(t)) {
    return {
      ...base,
      kind: "input",
      fields: Object.values(t.getFields()).map((f) => ({ name: f.name, type: String(f.type), description: f.description ?? "", args: [], deprecated: f.deprecationReason ?? null })),
    };
  }
  return { ...base, kind: "scalar" };
}

export interface RootDocs {
  kind: "query" | "mutation" | "subscription";
  typeName: string;
  fields: DocField[];
}

export function rootDocs(s: GraphQLSchema): RootDocs[] {
  const out: RootDocs[] = [];
  const add = (kind: RootDocs["kind"], t: ReturnType<GraphQLSchema["getQueryType"]>) => {
    if (t) out.push({ kind, typeName: t.name, fields: Object.values(t.getFields()).map(fieldDoc) });
  };
  add("query", s.getQueryType());
  add("mutation", s.getMutationType());
  add("subscription", s.getSubscriptionType());
  return out;
}

/** Type names matching a search (introspection types excluded). */
export function searchTypes(s: GraphQLSchema, q: string): string[] {
  const needle = q.trim().toLowerCase();
  return Object.keys(s.getTypeMap())
    .filter((n) => !n.startsWith("__") && (!needle || n.toLowerCase().includes(needle)))
    .sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// Query builder: a runnable operation for one root field.

function sampleValue(t: GraphQLInputType, depth = 0): unknown {
  const inner = getNullableType(t);
  if (isListType(inner)) return [];
  const named = getNamedType(inner) as GraphQLNamedType;
  if (isEnumType(named)) return named.getValues()[0]?.name ?? null;
  if (isInputObjectType(named)) {
    if (depth > 2) return {};
    const obj: Record<string, unknown> = {};
    for (const f of Object.values(named.getFields())) {
      if (isNonNullType(f.type) && f.defaultValue === undefined) obj[f.name] = sampleValue(f.type, depth + 1);
    }
    return obj;
  }
  if (isScalarType(named)) {
    switch (named.name) {
      case "Int":
      case "Float":
        return 0;
      case "Boolean":
        return false;
      default:
        return "";
    }
  }
  return null;
}

const MAX_SELECTED = 20;

export function buildOperation(
  s: GraphQLSchema,
  kind: RootDocs["kind"],
  fieldName: string,
): { query: string; variables: Record<string, unknown> } | null {
  const root = kind === "query" ? s.getQueryType() : kind === "mutation" ? s.getMutationType() : s.getSubscriptionType();
  const field = root?.getFields()[fieldName];
  if (!field) return null;
  const required = field.args.filter((a) => isNonNullType(a.type) && a.defaultValue === undefined);
  const variables: Record<string, unknown> = {};
  for (const a of required) variables[a.name] = sampleValue(a.type);
  const defs = required.length ? `(${required.map((a) => `$${a.name}: ${String(a.type)}`).join(", ")})` : "";
  const args = required.length ? `(${required.map((a) => `${a.name}: $${a.name}`).join(", ")})` : "";
  const ret = getNamedType(field.type);
  let selection = "";
  if (isObjectType(ret) || isInterfaceType(ret)) {
    const leaves = Object.values(ret.getFields())
      .filter((f) => isLeafType(getNamedType(f.type)) && !f.deprecationReason && !f.args.some((a) => isNonNullType(a.type) && a.defaultValue === undefined))
      .slice(0, MAX_SELECTED)
      .map((f) => `    ${f.name}`);
    selection = ` {\n${(leaves.length ? leaves : ["    __typename"]).join("\n")}\n  }`;
  } else if (isUnionType(ret)) {
    selection = " {\n    __typename\n  }";
  }
  const opName = fieldName.charAt(0).toUpperCase() + fieldName.slice(1);
  return { query: `${kind} ${opName}${defs} {\n  ${fieldName}${args}${selection}\n}\n`, variables };
}
