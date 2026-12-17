// Export Pulse environments and globals as Postman files, so they open in
// Postman (and re-import into Pulse) unchanged.

import type { KeyValue, SavedEnvironment } from "./types";

const uid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);

function values(vars: KeyValue[]) {
  return vars
    .filter((v) => v.key)
    .map((v) => ({
      key: v.key,
      value: v.value,
      type: v.secret ? "secret" : "default",
      enabled: v.enabled,
      ...(v.description ? { description: v.description } : {}),
    }));
}

export function environmentToPostman(env: SavedEnvironment): string {
  return JSON.stringify(
    {
      id: uid(),
      name: env.name,
      values: values(env.variables),
      _postman_variable_scope: "environment",
      _postman_exported_at: new Date().toISOString(),
      _postman_exported_using: "Pulse",
    },
    null,
    2,
  );
}

export function globalsToPostman(globals: KeyValue[]): string {
  return JSON.stringify(
    {
      id: uid(),
      name: "Globals",
      values: values(globals),
      _postman_variable_scope: "globals",
      _postman_exported_at: new Date().toISOString(),
      _postman_exported_using: "Pulse",
    },
    null,
    2,
  );
}

/** A filesystem-safe file name stem. */
export function fileStem(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim() || "export";
}
