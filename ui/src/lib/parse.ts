// Parsers for JSON that crosses a process boundary (the engine's HTTP replies, the plugin's events).
// Each one returns the typed value or throws a ParseError naming where the value went wrong, so a bad
// reply says "jobs[2].state: expected ..." instead of failing three components later. `object` keeps
// only the keys its shape names.

export class ParseError extends Error {
  constructor(
    readonly path: string,
    readonly expected: string,
  ) {
    super(`${path || "value"}: expected ${expected}`);
  }
}

export type Parser<T> = (value: unknown, path: string) => T;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const string: Parser<string> = (v, path) => {
  if (typeof v !== "string") throw new ParseError(path, "a string");
  return v;
};

export const number: Parser<number> = (v, path) => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ParseError(path, "a number");
  return v;
};

export const integer: Parser<number> = (v, path) => {
  if (!Number.isInteger(v)) throw new ParseError(path, "an integer");
  return v as number;
};

export const boolean: Parser<boolean> = (v, path) => {
  if (typeof v !== "boolean") throw new ParseError(path, "a boolean");
  return v;
};

/** Any JSON value, unchecked: for a body the reader parses later or never reads. */
export const unknown: Parser<unknown> = (v) => v;

export function range(min: number, max: number): Parser<number> {
  return (v, path) => {
    const n = number(v, path);
    if (n < min || n > max) throw new ParseError(path, `a number from ${min} to ${max}`);
    return n;
  };
}

export function oneOf<const L extends readonly (string | number | boolean)[]>(values: L): Parser<L[number]> {
  return (v, path) => {
    if (!values.includes(v as L[number])) throw new ParseError(path, values.map((x) => JSON.stringify(x)).join(" | "));
    return v as L[number];
  };
}

export function nullable<T>(p: Parser<T>): Parser<T | null> {
  return (v, path) => (v === null ? null : p(v, path));
}

export function array<T>(p: Parser<T>): Parser<T[]> {
  return (v, path) => {
    if (!Array.isArray(v)) throw new ParseError(path, "an array");
    return v.map((item, i) => p(item, `${path}[${i}]`));
  };
}

export function pair<A, B>(a: Parser<A>, b: Parser<B>): Parser<[A, B]> {
  return (v, path) => {
    if (!Array.isArray(v) || v.length !== 2) throw new ParseError(path, "a pair");
    return [a(v[0], `${path}[0]`), b(v[1], `${path}[1]`)];
  };
}

/** A field the sender may leave out: `fallback` stands in for it. */
export type Defaulted<T> = { parser: Parser<T>; fallback: T };
export const withDefault = <T>(parser: Parser<T>, fallback: T): Defaulted<T> => ({ parser, fallback });

type Shape<T> = { [K in keyof T]-?: Parser<T[K]> | Defaulted<T[K]> };

export function object<T>(shape: Shape<T>): Parser<T> {
  return (v, path) => {
    if (!isRecord(v)) throw new ParseError(path, "an object");
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(shape) as [string, Parser<unknown> | Defaulted<unknown>][]) {
      const at = path ? `${path}.${key}` : key;
      if (typeof field === "function") out[key] = field(v[key], at);
      else out[key] = v[key] === undefined ? field.fallback : field.parser(v[key], at);
    }
    return out as T;
  };
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parse<T>(p: Parser<T>, value: unknown, path = ""): Parsed<T> {
  try {
    return { ok: true, value: p(value, path) };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, error: e.message };
    throw e;
  }
}
