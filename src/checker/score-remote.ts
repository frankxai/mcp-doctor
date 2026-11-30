/**
 * Remote scoring for Streamable HTTP MCP servers, plus the 2026-07-28 readiness bar.
 *
 * score.ts reads a tool surface. This module connects over Streamable HTTP, runs the
 * 2025-11-25 initialize handshake a current client would, then probes the five protocol
 * behaviours the 2026-07-28 revision adds: server/discover, resultType, CacheableResult,
 * Mcp-Method header enforcement, and per-request _meta versioning.
 *
 * Fail-closed: initialize must answer within the deadline and must not 5xx. Anything else
 * is reported as 0/10 with the error instead of hanging or guessing.
 */

import { scoreTools, type ScoreReport, type ScoredTool } from "./score.js";
import { VERSION } from "../version.js";

const CLIENT_PROTOCOL = "2025-11-25";
const UNKNOWN_PROTOCOL = "1999-01-01";
const DEFAULT_TIMEOUT_MS = 10000;

type Json = Record<string, any>;

export interface ReadinessCriterion {
  id: "discover" | "resultType" | "cacheable" | "headers" | "meta_version";
  label: string;
  /** Each readiness criterion is worth 2 points, so the section totals 10. */
  points: 0 | 2;
  pass: boolean;
  detail: string;
}

export interface ReadinessReport {
  points: number;
  max: number;
  percent: number;
  criteria: ReadinessCriterion[];
  error?: string;
}

export interface RemoteScoreReport {
  url: string;
  server?: { name: string; version: string };
  toolCount: number;
  /** null only when the handshake failed, so no tool surface could be read. */
  score: ScoreReport | null;
  readiness: ReadinessReport;
  error?: string;
}

export type RemoteFailure = "timeout" | "http" | "protocol" | "url";

export class RemoteProbeError extends Error {
  constructor(public readonly kind: RemoteFailure, message: string) {
    super(message);
    this.name = "RemoteProbeError";
  }
}

interface RpcOutcome {
  status: number;
  headers: Headers;
  body?: Json;
  text: string;
}

function parseSse(text: string, id?: number | string): Json | undefined {
  let found: Json | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^data:\s?(.*)$/.exec(line);
    if (!match || !match[1].trim()) continue;
    try {
      const value = JSON.parse(match[1]) as Json;
      if (id === undefined || value.id === id || value.error !== undefined) found = value;
    } catch {
      // a non-JSON data line is not a response; keep looking
    }
  }
  return found;
}

async function post(
  url: string,
  payload: Json,
  headers: Record<string, string>,
  timeoutMs: number,
  sessionId?: string,
): Promise<RpcOutcome> {
  const requestHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": CLIENT_PROTOCOL,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    ...headers,
  };
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = (error as Error)?.name ?? "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new RemoteProbeError("timeout", `no response within ${timeoutMs} ms`);
    }
    throw new RemoteProbeError("protocol", `connection failed: ${(error as Error).message}`);
  }
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  let body: Json | undefined;
  if (text.trim()) {
    if (contentType.includes("text/event-stream")) {
      body = parseSse(text, payload.id as number | string | undefined);
    } else {
      try {
        body = JSON.parse(text) as Json;
      } catch {
        body = undefined;
      }
    }
  }
  return { status: response.status, headers: response.headers, body, text };
}

function resultOf(outcome: RpcOutcome): Json | undefined {
  return outcome.body?.result as Json | undefined;
}

function errorOf(outcome: RpcOutcome): Json | undefined {
  return outcome.body?.error as Json | undefined;
}

function criterion(
  id: ReadinessCriterion["id"],
  label: string,
  pass: boolean,
  detail: string,
): ReadinessCriterion {
  return { id, label, points: pass ? 2 : 0, pass, detail };
}

function readinessOf(criteria: ReadinessCriterion[], error?: string): ReadinessReport {
  const points = criteria.reduce((sum, item) => sum + item.points, 0);
  const max = 10;
  return {
    points,
    max,
    percent: Math.round((points / max) * 100),
    criteria,
    ...(error ? { error } : {}),
  };
}

export async function scoreRemote(
  url: string,
  options: { timeoutMs?: number; prefix?: string } = {},
): Promise<RemoteScoreReport> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return failed(url, "not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return failed(url, "URL must be http(s)");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let sessionId: string | undefined;
  let init: RpcOutcome;
  try {
    init = await post(url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: CLIENT_PROTOCOL,
        capabilities: {},
        clientInfo: { name: "mcp-doctor", version: VERSION },
      },
    }, {}, timeoutMs);
    if (init.status >= 500) throw new RemoteProbeError("http", `initialize returned HTTP ${init.status}`);
    if (init.body?.error && typeof init.body.error === "object") {
      throw new RemoteProbeError("protocol", `initialize failed: ${init.body.error.message ?? "JSON-RPC error"}`);
    }
    if (init.status >= 400) {
      const hint = typeof init.body?.error === "string" ? `: ${init.body.error}` : "";
      throw new RemoteProbeError("http", `initialize returned HTTP ${init.status}${hint}`);
    }
    if (!resultOf(init)) throw new RemoteProbeError("protocol", `initialize returned HTTP ${init.status} without a result`);
    sessionId = init.headers.get("mcp-session-id") ?? undefined;
  } catch (error) {
    return failed(url, error instanceof Error ? error.message : String(error));
  }
  const initResult = resultOf(init)!;
  const info = (initResult.serverInfo ?? initResult._meta?.["io.modelcontextprotocol/serverInfo"]) as
    | { name?: string; version?: string }
    | undefined;

  // The initialized notification is fire-and-forget; a server may answer 202 with no body.
  await post(url, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, {}, timeoutMs, sessionId).catch(() => undefined);

  let listOutcome: RpcOutcome | undefined;
  let tools: ScoredTool[] = [];
  try {
    listOutcome = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { "mcp-method": "tools/list" }, timeoutMs, sessionId);
    const listed = resultOf(listOutcome)?.tools;
    if (Array.isArray(listed)) tools = listed as ScoredTool[];
  } catch {
    listOutcome = undefined;
  }

  const criteria = await readinessCriteria(url, timeoutMs, sessionId, initResult, listOutcome);
  const server = info?.name ? { name: info.name, version: info.version ?? "" } : undefined;
  return {
    url,
    ...(server ? { server } : {}),
    toolCount: tools.length,
    score: scoreTools(tools, server?.name ?? url, options.prefix),
    readiness: readinessOf(criteria),
  };
}

async function readinessCriteria(
  url: string,
  timeoutMs: number,
  sessionId: string | undefined,
  initResult: Json,
  listOutcome: RpcOutcome | undefined,
): Promise<ReadinessCriterion[]> {
  const criteria: ReadinessCriterion[] = [];
  let discoverResult: Json | undefined;
  let discoverError: string | undefined;
  try {
    const discover = await post(url, { jsonrpc: "2.0", id: 2, method: "server/discover", params: {} }, {}, timeoutMs, sessionId);
    discoverResult = resultOf(discover);
    if (!discoverResult) {
      const err = errorOf(discover);
      discoverError = err ? `server/discover returned ${err.code}: ${err.message}` : `server/discover returned HTTP ${discover.status} without a result`;
    }
  } catch (error) {
    discoverError = error instanceof Error ? error.message : String(error);
  }
  const versions = discoverResult?.supportedVersions;
  if (Array.isArray(versions) && versions.length > 0) {
    criteria.push(criterion("discover", "server/discover answered with supportedVersions", true,
      `supportedVersions: ${versions.join(", ")}`));
  } else if (Array.isArray(discoverResult?.protocolVersions)) {
    criteria.push(criterion("discover", "server/discover answered with supportedVersions", false,
      "result uses protocolVersions; the 2026-07-28 schema field is supportedVersions"));
  } else {
    criteria.push(criterion("discover", "server/discover answered with supportedVersions", false,
      discoverError ?? "server/discover result has no supportedVersions"));
  }

  const listResult = listOutcome ? resultOf(listOutcome) : undefined;
  const missing = [
    initResult.resultType === "complete" ? "" : "initialize",
    listResult?.resultType === "complete" ? "" : "tools/list",
    discoverResult?.resultType === "complete" ? "" : "server/discover",
  ].filter(Boolean);
  criteria.push(criterion("resultType", "Every result carries resultType", missing.length === 0,
    missing.length === 0 ? "initialize, tools/list and server/discover all report resultType \"complete\""
      : `resultType "complete" missing on: ${missing.join(", ")}`));

  const ttl = listResult?.ttlMs;
  const scope = listResult?.cacheScope;
  const cacheable = typeof ttl === "number" && ttl >= 0 && (scope === "public" || scope === "private");
  criteria.push(criterion("cacheable", "tools/list is a CacheableResult (ttlMs + cacheScope)", cacheable,
    cacheable ? `ttlMs ${ttl}, cacheScope "${scope}"`
      : `tools/list lacks ${typeof ttl === "number" ? "" : "ttlMs "}${scope === "public" || scope === "private" ? "" : "cacheScope"}`.trim()));

  let badStatus = 0;
  let badCode: number | undefined;
  let goodServed = false;
  try {
    const mismatch = await post(url, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
      { "mcp-method": "tools/call" }, timeoutMs, sessionId);
    badStatus = mismatch.status;
    badCode = errorOf(mismatch)?.code;
    const match = await post(url, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
      { "mcp-method": "tools/list" }, timeoutMs, sessionId);
    goodServed = match.status === 200 && Array.isArray(resultOf(match)?.tools);
  } catch (error) {
    criteria.push(criterion("headers", "Mcp-Method headers enforced (SEP-2243)", false,
      error instanceof Error ? error.message : String(error)));
  }
  if (!criteria.some((item) => item.id === "headers")) {
    const rejected = badStatus === 400 && badCode === -32020;
    criteria.push(criterion("headers", "Mcp-Method headers enforced (SEP-2243)", rejected && goodServed,
      `mismatched header: HTTP ${badStatus || "error"}${badCode !== undefined ? ` code ${badCode}` : ""}; matching header served: ${goodServed ? "yes" : "no"}`));
  }

  let metaPass = false;
  let metaDetail = "no answer";
  try {
    const meta = await post(url, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": UNKNOWN_PROTOCOL } },
    }, { "mcp-method": "tools/list" }, timeoutMs, sessionId);
    const err = errorOf(meta);
    const data = err?.data as Json | undefined;
    metaPass = err?.code === -32022 && data?.requested === UNKNOWN_PROTOCOL && Array.isArray(data?.supported);
    metaDetail = err
      ? `error ${err.code}; data.requested ${data?.requested ?? "missing"}; data.supported ${Array.isArray(data?.supported) ? `${data!.supported.length} version(s)` : "missing"}`
      : `HTTP ${meta.status} without a JSON-RPC error`;
  } catch (error) {
    metaDetail = error instanceof Error ? error.message : String(error);
  }
  criteria.push(criterion("meta_version", "Unknown per-request _meta version gets -32022", metaPass, metaDetail));

  return criteria;
}

function failed(url: string, message: string): RemoteScoreReport {
  return {
    url,
    toolCount: 0,
    score: null,
    readiness: readinessOf([], message),
    error: message,
  };
}







