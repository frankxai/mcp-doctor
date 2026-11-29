/**
 * The eval harness behind `mcp-doctor eval`.
 *
 * `check` and `score` read a server's tool surface. `eval` exercises it: an eval
 * file names realistic multi-call tasks, each task's calls run in order through
 * tools/call against one spawned server, and a fail-closed verifier expression
 * asserts on the results. Exit 0 only when every task passes, so it is a CI gate.
 */

import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { probeStdioServer } from "../checker/check-server.js";

export interface EvalCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface EvalTask {
  name: string;
  description?: string;
  calls: EvalCall[];
  verifier: { type: "javascript"; expression: string };
}

export interface EvalFile {
  tasks: EvalTask[];
}

/** Per-call outcome handed to verifiers: `content` is the text block parsed as JSON when possible. */
export interface EvalCallResult {
  tool: string;
  ok: boolean;
  content?: unknown;
  structuredContent?: unknown;
}

export interface EvalTaskResult {
  name: string;
  pass: boolean;
  calls: number;
  error?: string;
}

export interface EvalReport {
  server?: { name: string; version: string };
  tasks: EvalTaskResult[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate eval-file bytes. Anything malformed throws — the caller maps that to exit 3. */
export function parseEvalFile(raw: string): EvalFile {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    throw new Error(`not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isObject(doc)) throw new Error("top level must be an object with a tasks array");
  const rawTasks = doc.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new Error("tasks must be a non-empty array (an eval that runs nothing cannot gate anything)");
  }
  const tasks: EvalTask[] = rawTasks.map((rawTask, index) => {
    const where = `tasks[${index}]`;
    if (!isObject(rawTask)) throw new Error(`${where} must be an object`);
    if (typeof rawTask.name !== "string" || !rawTask.name.trim()) throw new Error(`${where}.name must be a non-empty string`);
    if (!Array.isArray(rawTask.calls) || rawTask.calls.length === 0) throw new Error(`${where}.calls must be a non-empty array`);
    const calls: EvalCall[] = rawTask.calls.map((rawCall, callIndex) => {
      if (!isObject(rawCall)) throw new Error(`${where}.calls[${callIndex}] must be an object`);
      if (typeof rawCall.tool !== "string" || !rawCall.tool.trim()) throw new Error(`${where}.calls[${callIndex}].tool must be a non-empty string`);
      if (rawCall.args !== undefined && !isObject(rawCall.args)) throw new Error(`${where}.calls[${callIndex}].args must be an object`);
      return { tool: rawCall.tool, args: (rawCall.args ?? {}) as Record<string, unknown> };
    });
    const verifier = rawTask.verifier;
    if (!isObject(verifier)) throw new Error(`${where}.verifier must be an object`);
    if (verifier.type !== "javascript") throw new Error(`${where}.verifier.type must be "javascript"`);
    if (typeof verifier.expression !== "string" || !verifier.expression.trim()) throw new Error(`${where}.verifier.expression must be a non-empty string`);
    return {
      name: rawTask.name,
      ...(typeof rawTask.description === "string" ? { description: rawTask.description } : {}),
      calls,
      verifier: { type: "javascript", expression: verifier.expression },
    };
  });
  return { tasks };
}

export async function loadEvalFile(path: string): Promise<EvalFile> {
  return parseEvalFile(await readFile(path, "utf8"));
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type: "text"; text: string } => isObject(item) && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

/** JSON text blocks are parsed so verifiers can assert on both `content` and `structuredContent`. */
function toCallResult(tool: string, ok: boolean, content: unknown, structuredContent: unknown): EvalCallResult {
  const text = textOf(content);
  let parsed: unknown = text;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text; verifiers can assert on the string itself
    }
  }
  return { tool, ok, ...(parsed !== "" ? { content: parsed } : {}), ...(structuredContent !== undefined ? { structuredContent } : {}) };
}

/**
 * Spawn the server once, run initialize + tools/list, then every task's calls in order,
 * then each verifier. Fail-closed: a verifier (or call) that throws fails the task.
 */
export async function runEval(command: string, args: string[], evalFile: EvalFile, timeoutMs = 120000): Promise<EvalReport> {
  return probeStdioServer(command, args, async (client) => {
    await client.listTools();
    const server = client.getServerVersion();
    const results: EvalTaskResult[] = [];
    for (const task of evalFile.tasks) {
      const callResults: EvalCallResult[] = [];
      let callError: string | undefined;
      for (const call of task.calls) {
        try {
          const response = await client.callTool({ name: call.tool, arguments: call.args });
          const ok = response.isError !== true;
          callResults.push(toCallResult(call.tool, ok, response.content, response.structuredContent));
          if (!ok && callError === undefined) {
            const message = textOf(response.content).trim() || `tool ${call.tool} returned isError`;
            callError = message;
          }
        } catch (error) {
          callResults.push({ tool: call.tool, ok: false });
          if (callError === undefined) callError = error instanceof Error ? error.message : String(error);
        }
      }
      let pass = true;
      let verifierError: string | undefined;
      try {
        // The expression sees only results and assert; a throw fails the task (fail-closed).
        new Function("results", "assert", task.verifier.expression)(callResults, assert);
      } catch (error) {
        pass = false;
        verifierError = error instanceof Error ? error.message : String(error);
      }
      results.push({
        name: task.name,
        pass,
        calls: callResults.length,
        ...(callError !== undefined || verifierError !== undefined ? { error: callError ?? verifierError } : {}),
      });
    }
    return { server: server ? { name: server.name, version: server.version } : undefined, tasks: results };
  }, { timeoutMs });
}
