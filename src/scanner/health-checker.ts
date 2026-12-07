import { McpServerConfig, McpServerEntry } from "./config-reader.js";
import { classifyCommand, isPathLike, probeStdioServer, StdioProbeError } from "../checker/check-server.js";
import { homedir } from "os";
import { dirname } from "path";
export { redactSecrets, redactArgSecrets } from "../checker/check-server.js";

/**
 * `command-not-on-path` is deliberately not a failure class: a bare command the
 * audit's own PATH cannot see says nothing about the server (review finding 2).
 */
export type HealthStatus =
  | "healthy"
  | "broken"
  | "timeout"
  | "missing-command"
  | "command-not-on-path"
  | "missing-env"
  | "unchecked";

/**
 * The directories this entry could legitimately be launched from, most specific
 * first. A project-scoped registration is launched inside its project, so a
 * relative command resolves there before anywhere else; user-scoped entries are
 * launched from whichever project a session is in, so the home directory and the
 * audit's own directory are both legitimate.
 */
export function launchBasesFor(server: McpServerEntry): string[] {
  const bases =
    server.scope === "project-local" && server.projectPath
      ? [server.projectPath, homedir()]
      : server.scope === "mcp-json" && server.projectPath
        ? [dirname(server.projectPath), homedir()]
        : [homedir(), process.cwd()];
  return [...new Set(bases.filter((base) => base && base.length > 0))];
}

/**
 * A registration that cannot be probed, and why. `misconfigured` is a
 * structural defect (a human must fix the entry); `missing-env` is an
 * unconfigured credential. Neither is evidence that the server is gone, so
 * heal may name them but never quarantine them (review finding 2).
 */
export type ConfigProblem =
  | { kind: "misconfigured"; message: string }
  | { kind: "missing-env"; message: string };

export interface HealthResult {
  server: McpServerEntry;
  status: HealthStatus;
  message: string;
  responseTimeMs?: number;
  /** Redacted local diagnostic only; never include it in MCP results or tier reasons. */
  detail?: string;
  /** Structural classification, when the entry could not be probed at all. */
  problem?: "misconfigured" | "missing-env";
}

/** Pure structural classification of one registration; no probe, no I/O. */
export function configProblem(config: unknown): ConfigProblem | undefined {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { kind: "misconfigured", message: "Invalid server configuration" };
  }
  const typed = config as McpServerConfig;
  if (typed.type !== undefined && !["stdio", "sse", "streamable-http"].includes(typed.type)) {
    return { kind: "misconfigured", message: "Unsupported transport configuration" };
  }
  if (typed.type === "sse" || typed.type === "streamable-http") {
    return typeof typed.url !== "string" || !typed.url
      ? { kind: "misconfigured", message: "No remote URL configured" }
      : undefined;
  }
  if (typeof typed.command !== "string" || !typed.command) {
    return { kind: "misconfigured", message: "No command configured" };
  }
  if (typed.args !== undefined && (!Array.isArray(typed.args) || typed.args.some((arg) => typeof arg !== "string"))) {
    return { kind: "misconfigured", message: "Invalid command arguments" };
  }
  if (typed.env !== undefined && (typeof typed.env !== "object" || typed.env === null || Array.isArray(typed.env))) {
    return { kind: "misconfigured", message: "Invalid environment configuration" };
  }
  for (const [key, value] of Object.entries(typed.env ?? {})) {
    if (typeof value !== "string" || !value || value.startsWith("YOUR_") || value === "undefined") {
      return { kind: "missing-env", message: `Environment variable ${key} is not configured` };
    }
  }
  return undefined;
}

function configured(server: McpServerEntry): HealthResult | undefined {
  const problem = configProblem(server.config);
  if (problem) {
    return {
      server,
      status: problem.kind === "missing-env" ? "missing-env" : "broken",
      message: problem.message,
      problem: problem.kind,
    };
  }
  const typed = server.config as McpServerConfig;
  if (typed.type === "sse" || typed.type === "streamable-http") {
    return { server, status: "unchecked", message: "Remote protocol not tested" };
  }
  return undefined;
}

export async function checkServerHealth(server: McpServerEntry, timeoutMs = 10000): Promise<HealthResult> {
  const invalid = configured(server);
  if (invalid) return invalid;
  const start = Date.now();
  const command = server.config.command!;
  const bases = launchBasesFor(server);

  // Classify before spawning: `missing-command` must mean the server is gone,
  // not that this process could not see it (review finding 2).
  const resolution = classifyCommand(command, bases);
  if (resolution.kind === "path-missing") {
    return {
      server,
      status: "missing-command",
      message: `Server command does not exist; tried ${resolution.tried.join(", ")}`,
      responseTimeMs: Date.now() - start,
    };
  }
  if (resolution.kind === "not-on-path") {
    return {
      server,
      status: "command-not-on-path",
      message: `Server command is not on this audit's PATH (${resolution.pathCount} directories); the server may be healthy in its own shell`,
      responseTimeMs: Date.now() - start,
    };
  }

  try {
    const elapsed = await probeStdioServer(command, server.config.args ?? [], async (client) => {
      await client.ping();
      return Date.now() - start;
    }, { timeoutMs, env: server.config.env, ...(resolution.cwd ? { cwd: resolution.cwd } : {}) });
    return { server, status: "healthy", message: "MCP handshake verified", responseTimeMs: elapsed };
  } catch (error) {
    // A spawn that still reports ENOENT after the pre-flight only means death
    // when the command named a path; a bare name it cannot see is inconclusive.
    const status = error instanceof StdioProbeError && error.kind === "timeout"
      ? "timeout"
      : error instanceof StdioProbeError && error.kind === "missing-command"
        ? isPathLike(command) ? "missing-command" : "command-not-on-path"
        : "broken";
    const message = error instanceof StdioProbeError ? error.message : "MCP probe failed";
    return { server, status, message, responseTimeMs: Date.now() - start, ...(error instanceof StdioProbeError && error.detail ? { detail: error.detail } : {}) };
  }
}

export async function checkAllServers(servers: McpServerEntry[], options: { quick?: boolean; timeoutMs?: number } = {}): Promise<HealthResult[]> {
  if (options.quick) return servers.map((server) => configured(server) ?? { server, status: "unchecked", message: "Configuration checked; runtime not tested" });
  const results: HealthResult[] = [];
  for (const server of servers) results.push(await checkServerHealth(server, options.timeoutMs ?? 5000));
  return results;
}
