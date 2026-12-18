// One place that answers "what does {{name}} resolve to here, and from where?"
// for the editors (highlighting, hover, autocomplete). Mirrors the send-time
// precedence: environment (or the session scope when none is selected) >
// collection > globals; `$name` is a dynamic variable generated on send.

import type { KeyValue } from "./types";
import { DYNAMIC_VARS } from "./dynamic";

export type VarScopeKind = "global" | "collection" | "environment" | "session" | "dynamic" | "vault";

export interface VarInfo {
  name: string;
  value: string;
  kind: VarScopeKind;
  /** Where it comes from, for people: "Globals", the environment's name, … */
  source: string;
  secret?: boolean;
  /** Dynamic variables: what gets generated. */
  description?: string;
}

export interface VarIndex {
  /** Every defined (non-dynamic) name, sorted. */
  names: string[];
  get(name: string): VarInfo | undefined;
}

const DYNAMIC = new Map(DYNAMIC_VARS.map((d) => [d.name, d.description]));

export function buildVarIndex(input: {
  globals?: KeyValue[];
  collection?: { name: string; variables?: KeyValue[] };
  environment?: { name: string; variables: KeyValue[] };
  session?: Record<string, string>;
  /** Vault secret names: referenced as {{vault:name}}; values never reach the UI. */
  vault?: string[];
}): VarIndex {
  const map = new Map<string, VarInfo>();
  const put = (list: KeyValue[] | undefined, kind: VarScopeKind, source: string) => {
    for (const v of list ?? []) {
      if (v.enabled && v.key) map.set(v.key, { name: v.key, value: v.value, kind, source, secret: v.secret });
    }
  };
  put(input.globals, "global", "Globals");
  if (input.collection) put(input.collection.variables, "collection", input.collection.name);
  if (input.environment) put(input.environment.variables, "environment", input.environment.name);
  else
    for (const [k, v] of Object.entries(input.session ?? {})) {
      map.set(k, { name: k, value: v, kind: "session", source: "Session (no environment selected)" });
    }
  for (const n of input.vault ?? []) {
    map.set(`vault:${n}`, { name: `vault:${n}`, value: "", kind: "vault", source: "Vault (Keychain)", secret: true });
  }
  return {
    names: [...map.keys()].sort((a, b) => a.localeCompare(b)),
    get(name) {
      if (name.startsWith("$")) {
        const d = DYNAMIC.get(name);
        return d === undefined ? undefined : { name, value: "", kind: "dynamic", source: "Dynamic", description: d };
      }
      return map.get(name);
    },
  };
}

/** A value as it may be shown on screen: secrets masked. */
export function displayValue(v: VarInfo, max = 240): string {
  if (v.secret) return "•".repeat(Math.min(Math.max(v.value.length, 6), 16));
  return v.value.length > max ? `${v.value.slice(0, max)}…` : v.value;
}

export const SCOPE_LABEL: Record<VarScopeKind, string> = {
  global: "Global",
  collection: "Collection",
  environment: "Environment",
  session: "Session",
  dynamic: "Dynamic",
  vault: "Vault",
};

/** How well `name` answers what was typed after `{{` — lower is better, null
 *  hides it. Defined variables match anywhere; dynamic `$random…` ones only by
 *  the start of their name (so `{{ba` offers $randomBankAccount, not
 *  $randomDatabaseColumn). */
export function suggestionRank(name: string, typed: string): number | null {
  const t = typed.toLowerCase();
  const n = name.toLowerCase();
  if (name.startsWith("$")) {
    if (!t || n.startsWith(t)) return 3;
    const bare = n.replace(/^\$(random)?/, "");
    return bare.startsWith(t.replace(/^\$(random)?/, "")) ? 3 : null;
  }
  if (!t || n.startsWith(t)) return 0;
  return n.includes(t) ? 1 : null;
}

/** Names to offer for `typed`, best first. */
export function rankSuggestions(names: Iterable<string>, typed: string, limit = Infinity): string[] {
  const scored: [string, number][] = [];
  for (const n of names) {
    const r = suggestionRank(n, typed);
    if (r !== null) scored.push([n, r]);
  }
  scored.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  return scored.slice(0, limit).map(([n]) => n);
}
