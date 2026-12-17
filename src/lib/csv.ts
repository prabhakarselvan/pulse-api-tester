// RFC 4180 CSV parsing: quoted fields, "" escapes, CRLF/LF/CR line endings,
// a leading BOM. Used by the script sandbox (csv-parse) and runner data files.

export function parseCsvRows(text: string, delimiter = ","): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const n = src.length;
  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };
  while (i < n) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field === "") {
      quoted = true;
      i++;
    } else if (c === delimiter) {
      endField();
      i++;
    } else if (c === "\r" || c === "\n") {
      endRow();
      i += c === "\r" && src[i + 1] === "\n" ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
}

export interface CsvOptions {
  /** true: the first row names the columns and each row becomes an object. */
  columns?: boolean | string[];
  skip_empty_lines?: boolean;
  delimiter?: string;
  trim?: boolean;
}

/** csv-parse's synchronous API shape: arrays, or objects with `columns`. */
export function parseCsv(text: string, opts: CsvOptions = {}): unknown[] {
  let rows = parseCsvRows(String(text), opts.delimiter ?? ",");
  if (opts.trim) rows = rows.map((r) => r.map((f) => f.trim()));
  if (opts.skip_empty_lines) rows = rows.filter((r) => !(r.length === 1 && r[0] === ""));
  if (!opts.columns) return rows;
  const header = Array.isArray(opts.columns) ? opts.columns : rows.shift() ?? [];
  return rows.map((r) => Object.fromEntries(header.map((h, idx) => [h, r[idx] ?? ""])));
}

/** CSV (header row = variable names) or a JSON array of objects. */
export function parseDataFile(name: string, text: string): Record<string, string>[] {
  const trimmed = text.trim();
  if (/\.json$/i.test(name) || trimmed.startsWith("[")) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr)) throw new Error("A JSON data file must be an array of objects, one per iteration.");
    return arr.map((row) =>
      Object.fromEntries(
        Object.entries(row && typeof row === "object" ? row : {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
      ),
    );
  }
  return parseCsv(text, { columns: true, skip_empty_lines: true }) as Record<string, string>[];
}
