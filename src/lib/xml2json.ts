// A small XML → JSON converter producing the same shape as Postman's legacy
// `xml2Json()` (xml2js with explicitArray:false, trim:true, mergeAttrs:false):
//   <a x="1">hi</a>           → { a: { $: { x: "1" }, _: "hi" } }
//   <a><b>1</b><b>2</b></a>   → { a: { b: ["1", "2"] } }
//   <a/>                      → { a: "" }
// Pure JS on purpose: script workers have no DOMParser.

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

/** Parse well-formed XML into a node tree. Throws on malformed input. */
export function parseXml(src: string): XmlNode {
  let i = 0;
  const n = src.length;
  const fail = (msg: string): never => {
    throw new Error(`Invalid XML at position ${i}: ${msg}`);
  };
  const skipMisc = () => {
    // Whitespace, comments, processing instructions and doctype between elements.
    for (;;) {
      while (i < n && /\s/.test(src[i])) i++;
      if (src.startsWith("<?", i)) {
        const end = src.indexOf("?>", i);
        if (end < 0) fail("unterminated processing instruction");
        i = end + 2;
      } else if (src.startsWith("<!--", i)) {
        const end = src.indexOf("-->", i);
        if (end < 0) fail("unterminated comment");
        i = end + 3;
      } else if (src.startsWith("<!DOCTYPE", i) || src.startsWith("<!doctype", i)) {
        let depth = 0;
        while (i < n) {
          const c = src[i++];
          if (c === "[") depth++;
          else if (c === "]") depth--;
          else if (c === ">" && depth <= 0) break;
        }
      } else return;
    }
  };
  const readName = () => {
    const start = i;
    while (i < n && !/[\s/>=]/.test(src[i])) i++;
    if (i === start) fail("expected a name");
    return src.slice(start, i);
  };
  const element = (): XmlNode => {
    if (src[i] !== "<") fail("expected '<'");
    i++;
    const node: XmlNode = { name: readName(), attrs: {}, children: [], text: "" };
    for (;;) {
      while (i < n && /\s/.test(src[i])) i++;
      if (src[i] === "/" && src[i + 1] === ">") {
        i += 2;
        return node;
      }
      if (src[i] === ">") {
        i++;
        break;
      }
      if (i >= n) fail("unterminated start tag");
      const key = readName();
      while (i < n && /\s/.test(src[i])) i++;
      if (src[i] !== "=") fail(`attribute ${key} has no value`);
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      const q = src[i];
      if (q !== '"' && q !== "'") fail("attribute value must be quoted");
      const end = src.indexOf(q, i + 1);
      if (end < 0) fail("unterminated attribute value");
      node.attrs[key] = decode(src.slice(i + 1, end));
      i = end + 1;
    }
    // Content until the matching end tag.
    for (;;) {
      if (i >= n) fail(`missing </${node.name}>`);
      if (src.startsWith("</", i)) {
        i += 2;
        const name = readName();
        if (name !== node.name) fail(`expected </${node.name}> but found </${name}>`);
        while (i < n && /\s/.test(src[i])) i++;
        if (src[i] !== ">") fail("malformed end tag");
        i++;
        return node;
      }
      if (src.startsWith("<![CDATA[", i)) {
        const end = src.indexOf("]]>", i);
        if (end < 0) fail("unterminated CDATA");
        node.text += src.slice(i + 9, end);
        i = end + 3;
      } else if (src.startsWith("<!--", i)) {
        const end = src.indexOf("-->", i);
        if (end < 0) fail("unterminated comment");
        i = end + 3;
      } else if (src.startsWith("<?", i)) {
        const end = src.indexOf("?>", i);
        if (end < 0) fail("unterminated processing instruction");
        i = end + 2;
      } else if (src[i] === "<") {
        node.children.push(element());
      } else {
        const next = src.indexOf("<", i);
        const end = next < 0 ? n : next;
        node.text += decode(src.slice(i, end));
        i = end;
      }
    }
  };
  skipMisc();
  const root = element();
  skipMisc();
  if (i < n) fail("content after the root element");
  return root;
}

/** The subset of xml2js options scripts use. */
export interface Xml2JsOptions {
  explicitArray?: boolean;
  explicitRoot?: boolean;
  mergeAttrs?: boolean;
  trim?: boolean;
  attrkey?: string;
  charkey?: string;
  ignoreAttrs?: boolean;
}

function convert(node: XmlNode, o: Required<Xml2JsOptions>): unknown {
  const obj: Record<string, unknown> = {};
  const add = (key: string, v: unknown) => {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const cur = obj[key];
      obj[key] = Array.isArray(cur) ? [...cur, v] : [cur, v];
    } else {
      obj[key] = o.explicitArray ? [v] : v;
    }
  };
  if (!o.ignoreAttrs && Object.keys(node.attrs).length) {
    if (o.mergeAttrs) for (const [k, v] of Object.entries(node.attrs)) add(k, v);
    else obj[o.attrkey] = { ...node.attrs };
  }
  for (const child of node.children) add(child.name, convert(child, o));
  // Whitespace-only text is dropped either way; `trim` only affects real text.
  const text = node.text.trim() ? (o.trim ? node.text.trim() : node.text) : "";
  if (text) obj[o.charkey] = text;
  const keys = Object.keys(obj);
  if (keys.length === 0) return "";
  if (keys.length === 1 && keys[0] === o.charkey) return text;
  return obj;
}

/** Convert XML with xml2js semantics (its defaults unless overridden). */
export function xmlToJs(xml: string, opts: Xml2JsOptions = {}): unknown {
  const o: Required<Xml2JsOptions> = {
    explicitArray: true,
    explicitRoot: true,
    mergeAttrs: false,
    trim: false,
    attrkey: "$",
    charkey: "_",
    ignoreAttrs: false,
    ...opts,
  };
  const root = parseXml(String(xml));
  const value = convert(root, o);
  return o.explicitRoot ? { [root.name]: value } : value;
}

/** Postman-compatible `xml2Json(xml)`: `{ rootName: value }`. */
export function xml2Json(xml: string): Record<string, unknown> {
  return xmlToJs(xml, { explicitArray: false, trim: true }) as Record<string, unknown>;
}
