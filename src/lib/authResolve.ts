// Collection/folder-level auth inheritance (Postman-style "Inherit auth from
// parent"). A request whose auth kind is "inherit" takes the nearest ancestor
// auth: closest enclosing folder first, then the collection.

import type { Auth, Collection, CollectionItem, HttpRequest } from "./types";

/** The folder chain (root→…) enclosing the item with `id`, or null if absent. */
function folderChainTo(
  items: CollectionItem[],
  id: string,
  trail: CollectionItem[] = [],
): CollectionItem[] | null {
  for (const it of items) {
    if (it.id === id) return trail;
    if (it.kind === "folder") {
      const r = folderChainTo(it.children ?? [], id, [...trail, it]);
      if (r) return r;
    }
  }
  return null;
}

function overrides(a: Auth | undefined): a is Auth {
  return !!a && !!a.kind && a.kind !== "inherit";
}

/** The effective inherited auth for an item, or null if nothing overrides. */
export function resolveInheritedAuth(
  collection: Collection | undefined,
  itemId: string | undefined,
): Auth | null {
  if (!collection) return null;
  if (itemId) {
    const chain = folderChainTo(collection.items, itemId);
    if (chain) {
      for (let i = chain.length - 1; i >= 0; i--) {
        if (overrides(chain[i].auth)) return chain[i].auth as Auth;
      }
    }
  }
  if (overrides(collection.auth)) return collection.auth as Auth;
  return null;
}

/** Replace an "inherit" request auth with the resolved parent auth (or none). */
export function resolveRequestAuth(
  request: HttpRequest,
  collection: Collection | undefined,
  itemId: string | undefined,
): HttpRequest {
  if (request.auth.kind !== "inherit") return request;
  const inherited = resolveInheritedAuth(collection, itemId);
  if (!inherited) return { ...request, auth: { ...request.auth, kind: "none" } };
  return { ...request, auth: inherited };
}

/** A short description of where inherited auth comes from, for the UI. */
export function inheritedAuthSource(
  collection: Collection | undefined,
  itemId: string | undefined,
): string | null {
  if (!collection) return null;
  if (itemId) {
    const chain = folderChainTo(collection.items, itemId);
    if (chain) {
      for (let i = chain.length - 1; i >= 0; i--) {
        if (overrides(chain[i].auth)) {
          return `folder “${chain[i].name}” (${(chain[i].auth as Auth).kind})`;
        }
      }
    }
  }
  if (overrides(collection.auth)) {
    return `collection “${collection.name}” (${(collection.auth as Auth).kind})`;
  }
  return null;
}

/** Who owns the auth an "inherit" request ends up with: a folder (its id) or
 *  the collection itself (folderId null). Null when nothing overrides. */
export function inheritedAuthOwner(
  collection: Collection | undefined,
  itemId: string | undefined,
): { folderId: string | null } | null {
  if (!collection) return null;
  if (itemId) {
    const chain = folderChainTo(collection.items, itemId);
    if (chain) {
      for (let i = chain.length - 1; i >= 0; i--) {
        if (overrides(chain[i].auth)) return { folderId: chain[i].id };
      }
    }
  }
  return overrides(collection.auth) ? { folderId: null } : null;
}
