// A compact JSON Schema validator for test scripts (pm.response.to.have.jsonSchema,
// and the `ajv` / `tv4` shims). Covers the keywords tests actually use from
// drafts 4–7: type, enum, const, properties, required, additionalProperties,
// patternProperties, min/maxProperties, items (list or tuple), additionalItems,
// min/maxItems, uniqueItems, contains, numeric bounds (draft-4 boolean and
// draft-6 numeric exclusive forms), multipleOf, min/maxLength, pattern,
// allOf/anyOf/oneOf/not, if/then/else, dependencies/dependentRequired, and
// local $ref ("#", "#/definitions/…", "#/$defs/…"). `format` is not checked
// (ajv doesn't either without ajv-formats).

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SchemaError {
  /** JSON-pointer-ish path of the offending value, "" for the root. */
  path: string;
  message: string;
}

export interface SchemaResult {
  valid: boolean;
  errors: SchemaError[];
}

const typeOf = (v: any): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" && Number.isInteger(v) ? "integer" : typeof v;

function matchesType(v: any, t: string): boolean {
  const actual = typeOf(v);
  if (t === "number") return actual === "number" || actual === "integer";
  return actual === t;
}

function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

function resolveRef(root: any, ref: string): any {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) throw new Error(`Only local $ref is supported (got ${ref})`);
  return ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce((node, key) => (node == null ? undefined : node[key]), root);
}

const show = (v: any) => {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};

function check(schema: any, data: any, path: string, root: any, errors: SchemaError[], depth: number): void {
  if (depth > 64) {
    errors.push({ path, message: "schema nesting too deep (circular $ref?)" });
    return;
  }
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    errors.push({ path, message: "no value is allowed here" });
    return;
  }
  if (typeof schema !== "object" || schema === null) return;
  const err = (message: string, at = path) => errors.push({ path: at, message });

  if (typeof schema.$ref === "string") {
    const target = resolveRef(root, schema.$ref);
    if (target === undefined) err(`can't resolve $ref ${schema.$ref}`);
    else check(target, data, path, root, errors, depth + 1);
    // Draft ≤7: siblings of $ref are ignored.
    return;
  }

  if (schema.type !== undefined) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(data, t))) {
      err(`should be ${types.join(" or ")} but is ${typeOf(data) === "integer" ? "number" : typeOf(data)}`);
      return; // further keywords would only add noise
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e: any) => deepEqual(e, data))) {
    err(`should be one of ${show(schema.enum)}`);
  }
  if ("const" in schema && !deepEqual(schema.const, data)) err(`should be equal to ${show(schema.const)}`);

  // Numbers
  if (typeof data === "number") {
    if (typeof schema.minimum === "number") {
      const excl = schema.exclusiveMinimum === true;
      if (excl ? data <= schema.minimum : data < schema.minimum)
        err(`should be ${excl ? ">" : ">="} ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number") {
      const excl = schema.exclusiveMaximum === true;
      if (excl ? data >= schema.maximum : data > schema.maximum)
        err(`should be ${excl ? "<" : "<="} ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && data <= schema.exclusiveMinimum)
      err(`should be > ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === "number" && data >= schema.exclusiveMaximum)
      err(`should be < ${schema.exclusiveMaximum}`);
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const q = data / schema.multipleOf;
      if (Math.abs(q - Math.round(q)) > 1e-9) err(`should be a multiple of ${schema.multipleOf}`);
    }
  }

  // Strings
  if (typeof data === "string") {
    const len = [...data].length;
    if (typeof schema.minLength === "number" && len < schema.minLength)
      err(`should NOT be shorter than ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && len > schema.maxLength)
      err(`should NOT be longer than ${schema.maxLength} characters`);
    if (typeof schema.pattern === "string") {
      let re: RegExp | null = null;
      try {
        re = new RegExp(schema.pattern, "u");
      } catch {
        err(`invalid pattern ${schema.pattern}`);
      }
      if (re && !re.test(data)) err(`should match pattern "${schema.pattern}"`);
    }
  }

  // Arrays
  if (Array.isArray(data)) {
    if (typeof schema.minItems === "number" && data.length < schema.minItems)
      err(`should NOT have fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && data.length > schema.maxItems)
      err(`should NOT have more than ${schema.maxItems} items`);
    if (schema.uniqueItems === true) {
      outer: for (let i = 0; i < data.length; i++) {
        for (let k = i + 1; k < data.length; k++) {
          if (deepEqual(data[i], data[k])) {
            err(`should NOT have duplicate items (items ## ${i} and ${k} are identical)`);
            break outer;
          }
        }
      }
    }
    if (Array.isArray(schema.items)) {
      schema.items.forEach((s: any, i: number) => {
        if (i < data.length) check(s, data[i], `${path}/${i}`, root, errors, depth + 1);
      });
      if (schema.additionalItems !== undefined) {
        for (let i = schema.items.length; i < data.length; i++) {
          check(schema.additionalItems, data[i], `${path}/${i}`, root, errors, depth + 1);
        }
      }
    } else if (schema.items !== undefined) {
      data.forEach((v, i) => check(schema.items, v, `${path}/${i}`, root, errors, depth + 1));
    }
    if (schema.contains !== undefined) {
      const any = data.some((v) => {
        const e: SchemaError[] = [];
        check(schema.contains, v, path, root, e, depth + 1);
        return e.length === 0;
      });
      if (!any) err("should contain a valid item");
    }
  }

  // Objects
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const keys = Object.keys(data);
    if (Array.isArray(schema.required)) {
      for (const r of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(data, r)) err(`should have required property '${r}'`);
      }
    }
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties)
      err(`should NOT have fewer than ${schema.minProperties} properties`);
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties)
      err(`should NOT have more than ${schema.maxProperties} properties`);
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const patterns: [RegExp, any][] = [];
    if (schema.patternProperties && typeof schema.patternProperties === "object") {
      for (const [p, s] of Object.entries(schema.patternProperties)) {
        try {
          patterns.push([new RegExp(p, "u"), s]);
        } catch {
          err(`invalid patternProperties regex ${p}`);
        }
      }
    }
    for (const k of keys) {
      const at = `${path}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      let matched = false;
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        matched = true;
        check(props[k], data[k], at, root, errors, depth + 1);
      }
      for (const [re, s] of patterns) {
        if (re.test(k)) {
          matched = true;
          check(s, data[k], at, root, errors, depth + 1);
        }
      }
      if (!matched && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) err(`should NOT have additional property '${k}'`);
        else check(schema.additionalProperties, data[k], at, root, errors, depth + 1);
      }
    }
    const deps = schema.dependentRequired ?? schema.dependencies;
    if (deps && typeof deps === "object") {
      for (const [k, dep] of Object.entries(deps)) {
        if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
        if (Array.isArray(dep)) {
          for (const d of dep as string[]) {
            if (!Object.prototype.hasOwnProperty.call(data, d))
              err(`should have property '${d}' when property '${k}' is present`);
          }
        } else check(dep, data, path, root, errors, depth + 1);
      }
    }
  }

  // Combinators
  if (Array.isArray(schema.allOf)) schema.allOf.forEach((s: any) => check(s, data, path, root, errors, depth + 1));
  const passes = (s: any) => {
    const e: SchemaError[] = [];
    check(s, data, path, root, e, depth + 1);
    return e.length === 0;
  };
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(passes)) err("should match some schema in anyOf");
  if (Array.isArray(schema.oneOf)) {
    const n = schema.oneOf.filter(passes).length;
    if (n !== 1) err(`should match exactly one schema in oneOf (matched ${n})`);
  }
  if (schema.not !== undefined && passes(schema.not)) err("should NOT be valid against the schema in 'not'");
  if (schema.if !== undefined) {
    if (passes(schema.if)) {
      if (schema.then !== undefined) check(schema.then, data, path, root, errors, depth + 1);
    } else if (schema.else !== undefined) check(schema.else, data, path, root, errors, depth + 1);
  }
}

export function validateJsonSchema(schema: unknown, data: unknown): SchemaResult {
  const errors: SchemaError[] = [];
  try {
    check(schema, data, "", schema, errors, 0);
  } catch (e) {
    errors.push({ path: "", message: e instanceof Error ? e.message : String(e) });
  }
  return { valid: errors.length === 0, errors };
}
