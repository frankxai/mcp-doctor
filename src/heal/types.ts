// Shared types, output helpers, and the byte-level JSON span anatomy used by
// the heal ladder. Quarantine is a *surgical* edit: locate the raw member span
// in the file, relocate it into a quarantined[] block, and leave every other
// byte of the file untouched.
import { createHash } from "crypto";
import { dirname, isAbsolute, join, resolve } from "path";
import {
  chmodSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import type { ReconstructionRecord } from "./reconstruct.js";
import type { ReceiptEntrySummary } from "./receipt-diff.js";

export type RepairRung = "H1";

export type ConfigFileScope = "user" | "project-local";

export interface HealSourceEntry {
  name: string;
  scope: ConfigFileScope;
  configPath: string;
  projectPath?: string;
  config: unknown;
}

export type SkippedClass = "unauthenticated" | "remote-untested" | "transient" | "misconfigured";

export interface HealPlanItem {
  rung: RepairRung;
  source: HealSourceEntry;
  /** Redacted, human-readable reason; deterministic and stored in the receipt. */
  reason: string;
  /** Diagnostic from the failed probe; printed only, never stored in the config. */
  detail?: string;
  /** Raw byte span of the `"<name>": <value>` member inside the config text. */
  span: MemberSpan;
  parsed: unknown;
}

export interface SkippedEntry {
  source: HealSourceEntry;
  skipClass: SkippedClass;
  message: string;
}

export interface HealPlan {
  items: HealPlanItem[];
  skipped: SkippedEntry[];
}

export interface HealReceipt {
  id: string;
  rung: RepairRung;
  server: string;
  configPath: string;
  /**
   * Salt for every digest in this receipt (32 random bytes, hex). Unique per
   * receipt, so no value hash is comparable across receipts and no wordlist can
   * be replayed against one (review finding 3).
   */
  salt: string;
  /**
   * sha256 of this server's own registration bytes under this receipt's salt.
   * Not the history store's key: the store keeps its own unsalted identity hash,
   * and a receipt is the artifact that travels, so its digest is salted.
   */
  configHash: string;
  preImageSha256: string;
  postImageSha256: string;
  /**
   * Structural summaries only: the server name, its key names, and a salted
   * digest per value. No config value is ever stored in a receipt (review
   * findings 1 and 3).
   */
  diff: {
    removedEntries: ReceiptEntrySummary[];
    quarantinedEntries: Array<ReceiptEntrySummary & { reason: string }>;
  };
  /** Hole-punched bytes plus offsets; enough to rebuild the pre-image, no values. */
  reconstruction: ReconstructionRecord;
}

// ---- minimal output vocabulary matching reporter/format.ts style ----
export function bold(text: string): string { return `\x1b[1m${text}\x1b[0m`; }
export function dim(text: string): string { return `\x1b[90m${text}\x1b[0m`; }
export function red(text: string): string { return `\x1b[31m${text}\x1b[0m`; }
export function green(text: string): string { return `\x1b[32m${text}\x1b[0m`; }
export function yellow(text: string): string { return `\x1b[33m${text}\x1b[0m`; }

export function ruler(): string {
  return "  " + "─".repeat(50);
}

// ---- hashing ----
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * A salted, position-bound reference to one value inside a receipt (review
 * finding 3). The salt is unique per receipt and stored in it, so a receipt is
 * still self-verifiable while `sha256("hunter2")` is not an oracle: without the
 * salt a wordlist cannot be replayed, and the same value at the same position in
 * another receipt hashes differently.
 */
export function saltedDigest(salt: string, position: string, serialized: string): string {
  return sha256Hex(`${salt}\u0000${position}\u0000${serialized}`);
}

/** Receipts and artifacts live next to the config they heal. */
export function healDirFor(configPath: string): string {
  return join(dirname(configPath), ".mcp-doctor", "heal");
}

// Only mcp-doctor may generate receipt ids; refuse anything path-like.
export const RECEIPT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

// ---- byte-level JSON member scanning ----
// The config is pre-validated with JSON.parse before these scanners run, so
// they only ever walk valid JSON and never need to recover from errors.

export interface MemberSpan {
  name: string;
  /** Index of the opening quote of the key. */
  memberStart: number;
  /** Index of the first byte of the value. */
  valueStart: number;
  /** Index one past the last byte of the value (exclusive). */
  valueEnd: number;
}

export interface ObjectSpan {
  start: number;
  end: number; // exclusive
  members: MemberSpan[];
}

export function findMember(members: MemberSpan[], name: string): MemberSpan | undefined {
  return members.find((m) => m.name === name);
}

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

export function skipWs(text: string, i: number): number {
  while (i < text.length && isWs(text[i])) i++;
  return i;
}

/** Parse a JSON string literal starting at `i`; returns the decoded name and start/end positions. */
export function parseJsonString(text: string, i: number): { value: string; start: number; end: number } | null {
  if (text[i] !== '"') return null;
  const start = i;
  let out = "";
  i++;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') return { value: out, start, end: i + 1 };
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) return null;
      if (next === "u") {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      const mapped = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }[next];
      if (mapped === undefined) return null;
      out += mapped;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return null;
}

/** Return the exclusive end of the JSON value starting at `i` (string, number, literal, object, array). */
export function scanValueEnd(text: string, i: number): number | null {
  const ch = text[i];
  if (ch === '"' || ch === "{" || ch === "[") {
    // A string literal parses directly; braces/arrays walk nested structure.
    if (ch === '"') {
      const s = parseJsonString(text, i);
      return s ? s.end : null;
    }
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') {
        const s = parseJsonString(text, i);
        if (!s) return null;
        i = s.end;
        continue;
      }
      if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return null;
  }
  // number, true, false, null: whitespace/comma/close-brace terminate
  while (i < text.length && !isWs(text[i]) && text[i] !== "," && text[i] !== "}" && text[i] !== "]") i++;
  return i;
}

/** Parse the object whose `{` sits at `i`; lists member spans at this level. */
export function parseObjectAt(text: string, i: number): ObjectSpan | null {
  i = skipWs(text, i);
  if (text[i] !== "{") return null;
  const start = i;
  i++;
  const members: MemberSpan[] = [];
  while (true) {
    i = skipWs(text, i);
    const c = text[i];
    if (c === "}") return { start, end: i + 1, members };
    if (c === ",") { i++; continue; }
    const key = parseJsonString(text, i);
    if (!key) return null;
    i = skipWs(text, key.end);
    if (text[i] !== ":") return null;
    i = skipWs(text, i + 1);
    const valueStart = i;
    const valueEnd = scanValueEnd(text, i);
    if (valueEnd === null) return null;
    members.push({ name: key.value, memberStart: key.start, valueStart, valueEnd });
    i = valueEnd;
  }
}

/** Parse the whole document (leading whitespace tolerated) as an object. */
export function parseRootObject(text: string): ObjectSpan | null {
  return parseObjectAt(text, 0);
}

export interface RawSpan {
  start: number;
  end: number;
}

/**
 * Group raw member spans into contiguous runs of adjacent dead siblings
 * (separated only by one comma and whitespace). Adjacent dead members at the
 * end of an object previously collided over that shared comma; treating them
 * as one run is the fix (PRD review FIX 3). Members separated by a live
 * sibling are never adjacent (the gap byte is not a comma in the same object).
 */
export function coalesceMemberSpans(text: string, spans: RawSpan[]): RawSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const groups: RawSpan[] = [];
  for (const span of sorted) {
    const last = groups[groups.length - 1];
    if (last && isAdjacentSibling(text, last.end, span.start)) {
      last.end = span.end;
    } else {
      groups.push({ ...span });
    }
  }
  return groups;
}

function isAdjacentSibling(text: string, prevEnd: number, nextStart: number): boolean {
  let i = skipWs(text, prevEnd);
  if (text[i] !== ",") return false;
  i = skipWs(text, i + 1);
  return i === nextStart;
}

/** Removal byte range for a group of adjacent dead members: the group text
 *  plus exactly one adjacent comma, first the one after it (a live sibling
 *  follows), else the one before it (the group ends the object). */
export function groupRemovalSpan(text: string, group: RawSpan): { start: number; end: number } {
  const after = skipWs(text, group.end);
  if (text[after] === ",") return { start: group.start, end: after + 1 };
  let before = group.start - 1;
  while (before >= 0 && isWs(text[before])) before--;
  if (before >= 0 && text[before] === ",") return { start: before, end: group.end };
  return { start: group.start, end: group.end };
}

export interface SpliceEdit {
  start: number;
  end: number;
  replacement: string;
}

/** Apply non-overlapping edits against original-text indices, high to low. */
export function spliceAll(text: string, edits: SpliceEdit[]): string {
  let result = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    result = result.slice(0, e.start) + e.replacement + result.slice(e.end);
  }
  return result;
}

/**
 * Quarantine entry text: reuses the raw value bytes verbatim so the stored
 * config is exactly what the author had, never a re-serialized copy.
 */
export function quarantineEntryText(name: string, rawValue: string, reason: string): string {
  return `{"name":${JSON.stringify(name)},"config":${rawValue},"reason":${JSON.stringify(reason)}}`;
}

// ---- artifact persistence (PRD-001 §4.2, review finding 4) ----

/**
 * Resolve a symlinked artifact to what it points at, so replacing the contents
 * does not replace the user's link with a regular file. A dangling link is
 * resolved by hand; a missing path is returned unchanged.
 */
function artifactTarget(path: string): string {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      try {
        return realpathSync(path);
      } catch {
        const link = readlinkSync(path);
        return isAbsolute(link) ? link : resolve(dirname(path), link);
      }
    }
  } catch {
    // Not a link, or nothing there yet.
  }
  return path;
}

function existingMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * Temp file plus rename so a partially written artifact can never be read.
 *
 * The temporary file is created *exclusively* (`wx`) with its final mode and
 * chmoded before the rename, since the create mode is umask-masked. Without the
 * exclusive flag a stale temp file left by an earlier crash with the same pid
 * was opened and rewritten while keeping its own (possibly world-readable) mode,
 * and that window is the same exposure class as finding 4. If such a stale file
 * exists it is removed and the create retried, so the bytes always land in a
 * file this call made. A symlinked target is written through, keeping the link.
 */
export function writeArtifact(path: string, data: string, mode?: number): void {
  const target = artifactTarget(path);
  const effective = mode ?? existingMode(target) ?? 0o600;
  const tmp = `${target}.tmp-${process.pid}`;
  const create = () => writeFileSync(tmp, data, { encoding: "utf8", mode: effective, flag: "wx" });
  try {
    try {
      create();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Ours by name, and a temp from a crashed run with this pid is debris.
      unlinkSync(tmp);
      create();
    }
    chmodSync(tmp, effective);
    renameSync(tmp, target);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw error;
  }
}

