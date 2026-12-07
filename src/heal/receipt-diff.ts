// Structural summaries for receipts: what moved and which settings it had,
// never the values themselves.
//
// The receipt's diff exists so a human can see what heal did. It does not need
// the config's values, and storing them makes the receipt a credential sink:
// the old diff copied raw config text and then tried to scrub it with two
// heuristics, so any value in a position the heuristics did not recognise
// (an argument after `--connection-string`, a URL query string, a header,
// a nested object) survived in plaintext. This module removes the class of bug
// by construction: every value, wherever it sits, becomes a salted digest.
//
// The digest is salted with the receipt's own random salt and bound to the
// value's path (review finding 3). An unsalted sha256 per value was a wordlist
// oracle — `sha256(JSON.stringify("hunter2"))` is recoverable for a weak secret
// — and identical values in two receipts were trivially comparable. The salt is
// stored beside the hashes, so a holder of the receipt can still verify that a
// candidate value is the recorded one.
import { saltedDigest } from "./types.js";

export interface ReceiptValueRef {
  /** Dotted path with array indices, e.g. `args[1]` or `env.API_KEY`. */
  path: string;
  type: string;
  /** Salted digest of this value, bound to its path; never comparable across receipts. */
  sha256: string;
}

export interface ReceiptEntrySummary {
  server: string;
  /** Salted digest of this entry's raw registration bytes. */
  sha256: string;
  /** Top-level keys in config order; the useful, non-secret part. */
  keys: string[];
  /** One reference per value, including containers, in document order. */
  values: ReceiptValueRef[];
  /** True when a pathological entry hit the reference cap. */
  truncated?: boolean;
}

/** Bound the work for a pathological entry; a receipt is a summary. */
const MAX_REFS = 200;

/** Entry-level digest position; cannot collide with a value path. */
const ENTRY_POSITION = "\u0001entry";

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function walk(value: unknown, path: string, out: ReceiptValueRef[], salt: string, state: { truncated: boolean }): void {
  if (out.length >= MAX_REFS) {
    state.truncated = true;
    return;
  }
  const type = typeOf(value);
  const serialized = JSON.stringify(value) ?? String(value);
  const position = path || ".";
  out.push({ path: position, type, sha256: saltedDigest(salt, position, serialized) });
  if (type === "array") {
    (value as unknown[]).forEach((item, index) => walk(item, `${path}[${index}]`, out, salt, state));
  } else if (type === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      walk(child, path ? `${path}.${key}` : key, out, salt, state);
    }
  }
}

/** Summarize one server registration without exposing any of its values. */
export function summarizeEntry(server: string, rawValue: string, parsed: unknown, salt: string): ReceiptEntrySummary {
  const values: ReceiptValueRef[] = [];
  const state = { truncated: false };
  walk(parsed, "", values, salt, state);
  const isPlainObject = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  return {
    server,
    sha256: saltedDigest(salt, ENTRY_POSITION, rawValue),
    keys: isPlainObject ? Object.keys(parsed as Record<string, unknown>) : [],
    values,
    ...(state.truncated ? { truncated: true } : {}),
  };
}
