// A WSDL's SOAP operations as a Pulse collection: one POST request per
// operation, in "SOAP 1.1" / "SOAP 1.2" folders when the WSDL has both.

import { defaultRequest } from "./samples";
import { parseWsdl, type WsdlOperation } from "./soap";
import type { Collection, CollectionItem } from "./types";

const uid = () => crypto.randomUUID();

function requestItem(op: WsdlOperation): CollectionItem {
  const base = defaultRequest();
  return {
    id: uid(),
    kind: "request",
    name: op.name,
    children: [],
    request: {
      ...base,
      method: "POST",
      url: op.endpoint,
      body: { ...base.body, mode: "soap", soapVersion: op.version, soapAction: op.soapAction, soapEnvelope: op.envelope },
      description: op.soapAction ? `SOAP action: \`${op.soapAction}\`` : "",
    },
  };
}

export function wsdlToCollection(ops: WsdlOperation[], name: string): Collection {
  const versions = [...new Set(ops.map((o) => o.version))];
  const items: CollectionItem[] =
    versions.length > 1
      ? versions.map((v) => ({ id: uid(), kind: "folder", name: `SOAP ${v}`, children: ops.filter((o) => o.version === v).map(requestItem) }))
      : ops.map(requestItem);
  return { id: "", name, items, createdAt: 0, updatedAt: 0, description: `Imported from a WSDL (${ops.length} operation${ops.length === 1 ? "" : "s"}).` };
}

/** Parse a WSDL and build its collection; throws a readable error. */
export function parseWsdlCollection(xml: string, urlHint?: string): { collection: Collection; requestCount: number } {
  const r = parseWsdl(xml);
  if (r.error) throw new Error(r.error);
  let host = "";
  try {
    host = urlHint ? new URL(urlHint).host : "";
  } catch {
    /* not a URL */
  }
  const name = r.serviceName || host || "SOAP service";
  return { collection: wsdlToCollection(r.operations, name), requestCount: r.operations.length };
}
