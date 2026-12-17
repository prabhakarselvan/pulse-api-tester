// JSONPath for filtering responses (the syntax Postman's response filter
// accepts): $, .name, ['name'], [0], [-1], [0,2], [1:5:2], *, recursive
// descent (..), and filters [?(@.price < 10 && @.tags)] with ==, !=, ===,
// !==, <, <=, >, >=, =~ /regex/, &&, ||, !, parentheses and .length.
// Filter expressions are parsed, never eval'd.

type Key = string | number;
type Seg =
  | { t: "keys"; keys: Key[] }
  | { t: "wild" }
  | { t: "slice"; start?: number; end?: number; step?: number }
  | { t: "filter"; expr: Expr }
  | { t: "desc"; seg: Seg };

type Expr =
  | { t: "lit"; v: unknown }
  | { t: "path"; root: "@" | "$"; keys: (Key | "*")[] }
  | { t: "regex"; re: RegExp }
  | { t: "not"; e: Expr }
  | { t: "bin"; op: string; a: Expr; b: Expr };

export class JsonPathError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// ---------------------------------------------------------------- parsing --

class Cursor {
  i = 0;
  constructor(readonly s: string) {}
  peek(n = 0) {
    return this.s[this.i + n] ?? "";
  }
  eat(str: string) {
    if (this.s.startsWith(str, this.i)) {
      this.i += str.length;
      return true;
    }
    return false;
  }
  ws() {
    while (/\s/.test(this.peek())) this.i++;
  }
  done() {
    return this.i >= this.s.length;
  }
  fail(msg: string): never {
    throw new JsonPathError(`${msg} at position ${this.i + 1}`);
  }
}

function readIdent(c: Cursor): string {
  const m = /^[A-Za-z_$À-￿][\w$À-￿-]*/.exec(c.s.slice(c.i));
  if (!m) c.fail("Expected a name");
  c.i += m[0].length;
  return m[0];
}

function readString(c: Cursor): string {
  const q = c.peek();
  c.i++;
  let out = "";
  while (!c.done() && c.peek() !== q) {
    if (c.peek() === "\\") {
      c.i++;
      const e = c.peek();
      out += e === "n" ? "\n" : e === "t" ? "\t" : e;
      c.i++;
    } else {
      out += c.peek();
      c.i++;
    }
  }
  if (!c.eat(q)) c.fail("Unterminated string");
  return out;
}

function readNumber(c: Cursor): number {
  const m = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(c.s.slice(c.i));
  if (!m) c.fail("Expected a number");
  c.i += m[0].length;
  return Number(m[0]);
}

function parseBracket(c: Cursor): Seg {
  // after '['
  c.ws();
  if (c.eat("*")) {
    c.ws();
    if (!c.eat("]")) c.fail("Expected ]");
    return { t: "wild" };
  }
  if (c.eat("?")) {
    c.ws();
    const paren = c.eat("(");
    const expr = parseOr(c);
    c.ws();
    if (paren && !c.eat(")")) c.fail("Expected )");
    c.ws();
    if (!c.eat("]")) c.fail("Expected ]");
    return { t: "filter", expr };
  }
  // A slice: [start:end:step], each part optional.
  const close = c.s.indexOf("]", c.i);
  const inner = close < 0 ? "" : c.s.slice(c.i, close);
  if (inner.includes(":") && /^[\s\d:-]*$/.test(inner)) {
    const parts = inner.split(":").map((p) => p.trim());
    if (parts.length > 3) c.fail("A slice has at most start:end:step");
    const num = (p: string | undefined): number | undefined => {
      if (p === undefined || p === "") return undefined;
      const n = Number(p);
      if (!Number.isInteger(n)) c.fail("Slice bounds must be whole numbers");
      return n;
    };
    const slice: Seg = { t: "slice", start: num(parts[0]), end: num(parts[1]), step: num(parts[2]) };
    c.i = close + 1;
    return slice;
  }
  // Otherwise a union of names and indexes: ['a','b'] or [0,2,-1].
  const keys: Key[] = [];
  for (;;) {
    c.ws();
    if (c.peek() === "'" || c.peek() === '"') keys.push(readString(c));
    else if (/[-\d]/.test(c.peek())) {
      const n = readNumber(c);
      if (!Number.isInteger(n)) c.fail("Index must be a whole number");
      keys.push(n);
    } else c.fail("Expected a name in quotes, an index, * or ?()");
    c.ws();
    if (!c.eat(",")) break;
  }
  if (!c.eat("]")) c.fail("Expected ]");
  return { t: "keys", keys };
}

export function parseJsonPath(path: string): Seg[] {
  let src = path.trim();
  if (!src) throw new JsonPathError("Enter a JSONPath, e.g. $.data[*].id");
  // Accept the leading $ being omitted ("data.items[0]", ".data", "[0]").
  if (src[0] !== "$") src = src[0] === "." || src[0] === "[" ? `$${src}` : `$.${src}`;
  const c = new Cursor(src);
  c.eat("$");
  const segs: Seg[] = [];
  while (!c.done()) {
    c.ws();
    if (c.done()) break;
    if (c.eat("..")) {
      if (c.eat("*")) segs.push({ t: "desc", seg: { t: "wild" } });
      else if (c.eat("[")) segs.push({ t: "desc", seg: parseBracket(c) });
      else segs.push({ t: "desc", seg: { t: "keys", keys: [readIdent(c)] } });
    } else if (c.eat(".")) {
      if (c.eat("*")) segs.push({ t: "wild" });
      else segs.push({ t: "keys", keys: [readIdent(c)] });
    } else if (c.eat("[")) {
      segs.push(parseBracket(c));
    } else c.fail("Expected . or [");
  }
  return segs;
}

// Filter expressions -------------------------------------------------------

function parseOr(c: Cursor): Expr {
  let a = parseAnd(c);
  for (;;) {
    c.ws();
    if (c.eat("||")) a = { t: "bin", op: "||", a, b: parseAnd(c) };
    else return a;
  }
}
function parseAnd(c: Cursor): Expr {
  let a = parseNot(c);
  for (;;) {
    c.ws();
    if (c.eat("&&")) a = { t: "bin", op: "&&", a, b: parseNot(c) };
    else return a;
  }
}
function parseNot(c: Cursor): Expr {
  c.ws();
  if (c.peek() === "!" && c.peek(1) !== "=") {
    c.i++;
    return { t: "not", e: parseNot(c) };
  }
  return parseCmp(c);
}
const OPS = ["===", "!==", "==", "!=", "<=", ">=", "=~", "<", ">"];
function parseCmp(c: Cursor): Expr {
  const a = parsePrimary(c);
  c.ws();
  for (const op of OPS) {
    if (c.eat(op)) {
      c.ws();
      const b = op === "=~" && c.peek() === "/" ? parseRegex(c) : parsePrimary(c);
      return { t: "bin", op, a, b };
    }
  }
  return a;
}
function parseRegex(c: Cursor): Expr {
  c.i++; // '/'
  let body = "";
  while (!c.done() && c.peek() !== "/") {
    if (c.peek() === "\\") {
      body += c.peek() + c.peek(1);
      c.i += 2;
    } else {
      body += c.peek();
      c.i++;
    }
  }
  if (!c.eat("/")) c.fail("Unterminated regular expression");
  const flags = /^[gimsuy]*/.exec(c.s.slice(c.i))![0];
  c.i += flags.length;
  try {
    return { t: "regex", re: new RegExp(body, flags.replace("g", "")) };
  } catch {
    return c.fail("Invalid regular expression");
  }
}
function parsePrimary(c: Cursor): Expr {
  c.ws();
  const ch = c.peek();
  if (c.eat("(")) {
    const e = parseOr(c);
    c.ws();
    if (!c.eat(")")) c.fail("Expected )");
    return e;
  }
  if (ch === "'" || ch === '"') return { t: "lit", v: readString(c) };
  if (/[-\d]/.test(ch)) return { t: "lit", v: readNumber(c) };
  if (ch === "/") return parseRegex(c);
  if (ch === "@" || ch === "$") {
    c.i++;
    const keys: (Key | "*")[] = [];
    for (;;) {
      if (c.peek() === "." && c.peek(1) !== ".") {
        c.i++;
        if (c.eat("*")) keys.push("*");
        else keys.push(readIdent(c));
      } else if (c.peek() === "[") {
        c.i++;
        c.ws();
        if (c.peek() === "'" || c.peek() === '"') keys.push(readString(c));
        else if (c.eat("*")) keys.push("*");
        else keys.push(readNumber(c));
        c.ws();
        if (!c.eat("]")) c.fail("Expected ]");
      } else break;
    }
    return { t: "path", root: ch, keys };
  }
  for (const [word, v] of [["true", true], ["false", false], ["null", null], ["undefined", undefined]] as const) {
    if (c.s.startsWith(word, c.i) && !/[\w$]/.test(c.s[c.i + word.length] ?? "")) {
      c.i += word.length;
      return { t: "lit", v };
    }
  }
  return c.fail("Unexpected token in filter");
}

// -------------------------------------------------------------- evaluation --

function step(v: unknown, k: Key | "*"): unknown {
  if (k === "length" && (Array.isArray(v) || typeof v === "string")) return v.length;
  if (Array.isArray(v)) {
    if (typeof k === "number") return v[k < 0 ? v.length + k : k];
    return undefined;
  }
  if (isObj(v) && typeof k === "string" && own(v, k)) return v[k];
  return undefined;
}

function evalExpr(e: Expr, cur: unknown, root: unknown): unknown {
  switch (e.t) {
    case "lit":
      return e.v;
    case "regex":
      return e.re;
    case "path": {
      let v = e.root === "@" ? cur : root;
      for (const k of e.keys) {
        if (k === "*") return undefined;
        v = step(v, k);
        if (v === undefined) return undefined;
      }
      return v;
    }
    case "not":
      return !evalExpr(e.e, cur, root);
    case "bin": {
      if (e.op === "&&") return evalExpr(e.a, cur, root) && evalExpr(e.b, cur, root);
      if (e.op === "||") return evalExpr(e.a, cur, root) || evalExpr(e.b, cur, root);
      const a = evalExpr(e.a, cur, root);
      const b = evalExpr(e.b, cur, root);
      switch (e.op) {
        case "=~":
          return b instanceof RegExp && typeof a === "string" && b.test(a);
        case "===":
          return eqStrict(a, b);
        case "!==":
          return !eqStrict(a, b);
        case "==":
          return eqLoose(a, b);
        case "!=":
          return !eqLoose(a, b);
        default: {
          const comparable =
            (typeof a === "number" && typeof b === "number") || (typeof a === "string" && typeof b === "string");
          if (!comparable) return false;
          const x = a as number | string;
          const y = b as number | string;
          return e.op === "<" ? x < y : e.op === "<=" ? x <= y : e.op === ">" ? x > y : x >= y;
        }
      }
    }
  }
}

const eqStrict = (a: unknown, b: unknown) =>
  a === b || (typeof a === "object" && typeof b === "object" && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));
// eslint-disable-next-line eqeqeq
const eqLoose = (a: unknown, b: unknown) => (typeof a === "object" || typeof b === "object" ? eqStrict(a, b) : a == b);

function children(v: unknown): unknown[] {
  return Array.isArray(v) ? v : isObj(v) ? Object.values(v) : [];
}

function descendants(v: unknown, out: unknown[] = []): unknown[] {
  out.push(v);
  for (const c of children(v)) descendants(c, out);
  return out;
}

function apply(seg: Seg, v: unknown, root: unknown): unknown[] {
  switch (seg.t) {
    case "keys": {
      const out: unknown[] = [];
      for (const k of seg.keys) {
        if (k === "length" && (Array.isArray(v) || typeof v === "string")) out.push(v.length);
        else if (Array.isArray(v) && typeof k === "number") {
          const i = k < 0 ? v.length + k : k;
          if (i >= 0 && i < v.length) out.push(v[i]);
        } else if (isObj(v) && own(v, String(k))) out.push(v[String(k)]);
      }
      return out;
    }
    case "wild":
      return children(v);
    case "slice": {
      if (!Array.isArray(v)) return [];
      const n = v.length;
      const st = seg.step ?? 1;
      if (st === 0) return [];
      // Python slice bounds.
      const clampUp = (x: number) => (x < 0 ? Math.max(n + x, 0) : Math.min(x, n));
      const clampDown = (x: number) => (x < 0 ? Math.max(n + x, -1) : Math.min(x, n - 1));
      const start = st > 0 ? (seg.start === undefined ? 0 : clampUp(seg.start)) : seg.start === undefined ? n - 1 : clampDown(seg.start);
      const end = st > 0 ? (seg.end === undefined ? n : clampUp(seg.end)) : seg.end === undefined ? -1 : clampDown(seg.end);
      const out: unknown[] = [];
      for (let i = start; st > 0 ? i < end : i > end; i += st) out.push(v[i]);
      return out;
    }
    case "filter":
      return children(v).filter((c) => !!evalExpr(seg.expr, c, root));
    case "desc":
      return descendants(v).flatMap((d) => apply(seg.seg, d, root));
  }
}

/** Every value `path` selects in `json` (always an array, like JSONPath). */
export function queryJsonPath(json: unknown, path: string): unknown[] {
  const segs = parseJsonPath(path);
  let nodes: unknown[] = [json];
  for (const seg of segs) nodes = nodes.flatMap((n) => apply(seg, n, json));
  return nodes;
}
