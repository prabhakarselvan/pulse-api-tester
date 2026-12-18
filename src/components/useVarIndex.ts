import { useMemo } from "react";
import { useStore } from "../store";
import { buildVarIndex, type VarIndex } from "../lib/varIndex";

/** Variables visible to the current tab's request, with their scopes. */
export function useVarIndex(): VarIndex {
  const globals = useStore((s) => s.globals);
  const envs = useStore((s) => s.envs);
  const activeEnvId = useStore((s) => s.activeEnvId);
  const scriptVars = useStore((s) => s.scriptVars);
  const collections = useStore((s) => s.collections);
  const sourceId = useStore((s) => s.collectionSource?.collectionId);
  const vault = useStore((s) => s.vaultNames);
  return useMemo(() => {
    const env = envs.find((e) => e.id === activeEnvId);
    const col = sourceId ? collections.find((c) => c.id === sourceId) : undefined;
    return buildVarIndex({
      globals,
      collection: col ? { name: col.name, variables: col.variables } : undefined,
      environment: env ? { name: env.name, variables: env.variables } : undefined,
      session: scriptVars,
      vault,
    });
  }, [globals, envs, activeEnvId, scriptVars, collections, sourceId, vault]);
}
