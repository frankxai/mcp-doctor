#!/usr/bin/env node

import {
  scanAllServers,
  findDuplicates,
  findMissingEnvVars,
  findMisplacedConfigs,
} from "./scanner/config-reader.js";
import {
  checkAllServers,
  redactArgSecrets,
  redactSecrets,
} from "./scanner/health-checker.js";
import { analyzeTiers, generateOnDemandCommands } from "./analyzer/tier-optimizer.js";
import { listPresets, getPreset, generateInstallCommands, PRESETS } from "./analyzer/presets.js";
import {
  formatHeader,
  formatHealthReport,
  formatDuplicates,
  formatTierRecommendations,
  formatSummary,
  formatFixCommands,
  formatMisplacedConfigs,
} from "./reporter/format.js";
import { startMcpServer } from "./mcp-server.js";
import { checkServer, inspectServer } from "./checker/check-server.js";
import { scoreTools } from "./checker/score.js";
import { scoreRemote } from "./checker/score-remote.js";
import { loadEvalFile, runEval } from "./eval/run-eval.js";
import { detectInstalledAgents, scanAllAgents } from "./scanner/multi-agent-reader.js";

const HELP = `
  Usage: mcp-doctor <command> [options]

  Commands:
    audit              Full health check of all MCP servers
    audit --quick      Fast check (config only, no spawning)
    audit --project X  Filter to specific project path
    recommend          Show preset packs for your workflow
    recommend <pack>   Show details for a specific pack
    agents             Detect installed coding agents and their MCP configs
    serve              Run as an MCP server (for agent self-diagnosis)
    check -- <cmd>     Spawn a stdio MCP server, lint its tools, exit 1 on violations
    check --json -- <cmd>  Same, JSON report on stdout (for CI)
    score -- <cmd>     Grade a server's tool surface against best-in-class practice
    score --json --min 70 -- <cmd>  JSON report; exit 1 below the minimum percent
    score --prefix sis -- <cmd>     Grade names against a brand prefix other than the server name
    score --url <https://.../mcp>   Score a remote Streamable HTTP server, incl. 2026-07-28 readiness
    score --json --url <url>        JSON report with schema score and 2026-07-28 readiness (X/10)
    eval --file F -- <cmd>  Run an eval file's multi-call tasks against a stdio server
    eval --json --file F -- <cmd>  JSON report; exit 0 only when every task passes
    help               Show this help message

  Examples:
    npx @frankxai/mcp-doctor audit
    npx @frankxai/mcp-doctor audit --quick
    npx @frankxai/mcp-doctor recommend ai-architect
    npx @frankxai/mcp-doctor agents
    npx @frankxai/mcp-doctor check --json -- node dist/server.js
    npx @frankxai/mcp-doctor eval --file evals/my-server.eval.json -- node dist/server.js

  MCP Server Mode:
    claude mcp add mcp-doctor -- npx -y @frankxai/mcp-doctor serve
`;

async function runAudit(args: string[]) {
  const quick = args.includes("--quick");
  const projectIdx = args.indexOf("--project");
  const projectFilter =
    projectIdx !== -1 ? args[projectIdx + 1] : undefined;

  console.log(formatHeader());

  // Scan
  console.log("  Scanning MCP configuration...\n");
  const servers = scanAllServers(projectFilter);

  if (servers.length === 0) {
    console.log(
      "  No MCP servers found. Is Claude Code installed?\n  Expected config at: ~/.claude.json\n"
    );
    return;
  }

  console.log(`  Found ${servers.length} MCP server(s) across all scopes.\n`);

  // Health check
  if (!quick) {
    console.log("  Running health checks (this may take a moment)...\n");
  }
  const healthResults = await checkAllServers(servers, { quick });

  // Duplicates
  const duplicates = findDuplicates(servers);

  // Tier analysis
  const tiers = analyzeTiers(servers, healthResults);
  const toRemove = tiers.filter((t) => t.recommendedTier === "remove");
  const toOnDemand = tiers.filter((t) => t.recommendedTier === "on-demand");

  // Generate on-demand commands for servers that should move
  const onDemandServers = toOnDemand.map((t) => t.server);
  const onDemandCommands = generateOnDemandCommands(onDemandServers);
  for (const server of onDemandServers) {
    const command = onDemandCommands.get(server.name);
    if (command) onDemandCommands.set(server.name, redactArgSecrets(redactSecrets(command, server.config.env ?? {}), server.config.args ?? []));
  }

  // Misplaced config check (the #1 MCP misconfiguration)
  const misplaced = findMisplacedConfigs();

  // Output
  if (misplaced.length > 0) {
    console.log(formatMisplacedConfigs(misplaced));
  }
  console.log(formatHealthReport(healthResults));
  console.log(formatDuplicates(duplicates));
  console.log(formatTierRecommendations(tiers));

  const verifiedCount = quick ? 0 : healthResults.filter((r) => r.responseTimeMs !== undefined).length;
  console.log(
    formatSummary(
      servers.length,
      healthResults.filter((r) => r.status === "healthy").length,
      duplicates.size,
      toRemove.length,
      verifiedCount
    )
  );
  console.log(formatFixCommands(toRemove, onDemandCommands));
}

function runRecommend(args: string[]) {
  const packName = args[0];

  console.log(formatHeader());

  if (packName) {
    // Look up by preset key directly, or by matching formatted name
    const preset = PRESETS[packName] || listPresets().find(
      (p) => p.name.toLowerCase().replace(/\s+/g, "-") === packName
    );

    if (!preset) {
      console.log(`  Unknown preset: ${packName}\n`);
      console.log("  Available presets:");
      for (const p of listPresets()) {
        console.log(`    - ${p.name.toLowerCase().replace(/\s+/g, "-")}: ${p.description}`);
      }
      return;
    }

    console.log(`  \x1b[1m${preset.name}\x1b[0m`);
    console.log(`  ${preset.description}\n`);
    console.log("  Servers:");

    for (const server of preset.servers) {
      const tierIcon = server.tier === "always-on" ? "\x1b[32m●\x1b[0m" : "\x1b[33m◐\x1b[0m";
      console.log(`  ${tierIcon} ${server.name} \x1b[90m(${server.tier})\x1b[0m`);
      console.log(`    ${server.why}`);
    }

    console.log("\n  Install commands:");
    const commands = generateInstallCommands(preset);
    for (const cmd of commands) {
      console.log(`  \x1b[36m${cmd}\x1b[0m`);
    }
    console.log("");
    return;
  }

  // List all presets
  console.log("  \x1b[1mAVAILABLE PRESET PACKS\x1b[0m");
  console.log("  " + "─".repeat(50) + "\n");

  const presets = listPresets();
  for (const preset of presets) {
    const key = preset.name.toLowerCase().replace(/\s+/g, "-");
    const alwaysOn = preset.servers.filter((s) => s.tier === "always-on").length;
    const onDemand = preset.servers.filter((s) => s.tier === "on-demand").length;

    console.log(`  \x1b[1m${preset.name}\x1b[0m \x1b[90m(${key})\x1b[0m`);
    console.log(`  ${preset.description}`);
    console.log(
      `  \x1b[32m${alwaysOn} always-on\x1b[0m · \x1b[33m${onDemand} on-demand\x1b[0m\n`
    );
  }

  console.log("  \x1b[90mUsage: npx mcp-doctor recommend <pack-name>\x1b[0m\n");
}

function runAgents() {
  console.log(formatHeader());
  console.log("  Detecting installed coding agents...\n");

  const agents = detectInstalledAgents();

  if (agents.length === 0) {
    console.log("  No coding agents with MCP configs detected.\n");
    return;
  }

  for (const info of agents) {
    const icon = info.serverCount > 0 ? "\x1b[32m●\x1b[0m" : "\x1b[90m○\x1b[0m";
    console.log(`  ${icon} \x1b[1m${info.agent}\x1b[0m — ${info.serverCount} server(s)`);
    if (info.globalPath) console.log(`    \x1b[90mConfig: ${info.globalPath}\x1b[0m`);
    for (const pp of info.projectPaths) {
      console.log(`    \x1b[90mProject: ${pp}\x1b[0m`);
    }
  }

  const otherAgents = scanAllAgents();
  for (const { agent, servers } of otherAgents) {
    if (servers.length > 0) {
      console.log(`\n  \x1b[1m${agent} servers:\x1b[0m`);
      for (const s of servers) {
        const cmd = s.config.command ? `${s.config.command} ${(s.config.args || []).slice(0, 2).join(" ")}` : s.config.url || "";
        console.log(`    ${s.name} \x1b[90m→ ${cmd}\x1b[0m`);
      }
    }
  }
  console.log("");
}

function printReadiness(readiness: { points: number; max: number; criteria: { points: number; label: string; detail: string }[]; error?: string }): void {
  console.log(`\n  2026-07-28 readiness: ${readiness.points}/${readiness.max}`);
  if (readiness.error) console.log(`       \x1b[31m${readiness.error}\x1b[0m`);
  for (const item of readiness.criteria) {
    const mark = item.points === 2 ? "\x1b[32m●●\x1b[0m" : "\x1b[31m○○\x1b[0m";
    console.log(`  ${mark} ${item.label}`);
    if (item.points < 2) console.log(`       \x1b[90m${item.detail}\x1b[0m`);
  }
}

async function runScore(args: string[]): Promise<number> {
  const split = args.indexOf("--");
  const target = split === -1 ? [] : args.slice(split + 1);
  const flags = split === -1 ? args : args.slice(0, split);
  const minIndex = flags.indexOf("--min");
  const min = minIndex === -1 ? 0 : Number(flags[minIndex + 1]);
  const prefixIndex = flags.indexOf("--prefix");
  const prefix = prefixIndex === -1 ? undefined : flags[prefixIndex + 1];
  const urlIndex = flags.indexOf("--url");
  const url = urlIndex === -1 ? undefined : flags[urlIndex + 1];
  const badPrefix = prefixIndex !== -1 && !/^[a-z][a-z0-9_-]{0,40}$/i.test(prefix ?? "");
  let badUrl = false;
  if (url !== undefined) {
    try {
      const parsed = new URL(url);
      badUrl = parsed.protocol !== "http:" && parsed.protocol !== "https:";
    } catch {
      badUrl = true;
    }
  }
  if ((url === undefined && target.length === 0) || (url !== undefined && target.length > 0) ||
      !Number.isFinite(min) || min < 0 || min > 100 || badPrefix || badUrl) {
    console.error("  Usage: mcp-doctor score [--json] [--min <0-100>] [--prefix <service>] -- <command> [args...]");
    console.error("         mcp-doctor score [--json] [--min <0-100>] [--prefix <service>] --url <https://.../mcp>");
    return 1;
  }
  if (url !== undefined) {
    const remote = await scoreRemote(url, { prefix });
    if (flags.includes("--json")) {
      console.log(JSON.stringify(remote, null, 2));
    } else {
      const label = remote.server ? `${remote.server.name}@${remote.server.version}` : url;
      if (remote.score) {
        console.log(`  ${label} — ${remote.toolCount} tool(s) — schema score ${remote.score.points}/${remote.score.max} (${remote.score.percent}%)\n`);
        for (const item of remote.score.criteria) {
          const mark = item.points === 2 ? "\x1b[32m●●\x1b[0m" : item.points === 1 ? "\x1b[33m●○\x1b[0m" : "\x1b[31m○○\x1b[0m";
          console.log(`  ${mark} ${item.label}`);
          if (item.points < 2) {
            const shown = item.failing.slice(0, 5).join(", ");
            console.log(`       ${item.failing.length} tool(s): ${shown}${item.failing.length > 5 ? ", ..." : ""}`);
            console.log(`       \x1b[90m${item.advice}\x1b[0m`);
          }
        }
        console.log("\n  Also check by hand:");
        for (const line of remote.score.manual) console.log(`  - ${line}`);
      } else {
        console.error(`  Could not score ${url}: ${remote.error ?? "no tool surface"}`);
      }
      printReadiness(remote.readiness);
    }
    return remote.error !== undefined || remote.toolCount === 0 || (remote.score?.percent ?? 0) < min ? 1 : 0;
  }
  let inspected;
  try {
    inspected = await inspectServer(target[0], target.slice(1));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (flags.includes("--json")) console.log(JSON.stringify({ error: message }));
    else console.error(`  Could not start the server: ${message}`);
    return 1;
  }
  const report = scoreTools(inspected.tools, inspected.server?.name ?? target.join(" "), prefix);
  if (flags.includes("--json")) {
    console.log(JSON.stringify({ server: inspected.server, toolCount: inspected.tools.length, ...report }, null, 2));
  } else {
    const label = inspected.server ? `${inspected.server.name}@${inspected.server.version}` : target.join(" ");
    console.log(`  ${label} — ${inspected.tools.length} tool(s) — score ${report.points}/${report.max} (${report.percent}%)\n`);
    for (const item of report.criteria) {
      const mark = item.points === 2 ? "\x1b[32m●●\x1b[0m" : item.points === 1 ? "\x1b[33m●○\x1b[0m" : "\x1b[31m○○\x1b[0m";
      console.log(`  ${mark} ${item.label}`);
      if (item.points < 2) {
        const shown = item.failing.slice(0, 5).join(", ");
        console.log(`       ${item.failing.length} tool(s): ${shown}${item.failing.length > 5 ? ", ..." : ""}`);
        console.log(`       \x1b[90m${item.advice}\x1b[0m`);
      }
    }
    console.log("\n  Also check by hand:");
    for (const line of report.manual) console.log(`  - ${line}`);
  }
  return inspected.tools.length === 0 || report.percent < min ? 1 : 0;
}

async function runCheck(args: string[]): Promise<number> {
  const split = args.indexOf("--");
  const target = split === -1 ? [] : args.slice(split + 1);
  if (target.length === 0) {
    console.error("  Usage: mcp-doctor check [--json] -- <command> [args...]");
    return 1;
  }
  const report = await checkServer(target[0], target.slice(1));
  if (args.slice(0, split).includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const label = report.server ? `${report.server.name}@${report.server.version}` : target.join(" ");
    console.log(`  ${report.ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${label} — ${report.toolCount} tool(s)`);
    for (const issue of report.issues) {
      console.log(`    [${issue.rule}]${issue.tool ? ` ${issue.tool}:` : ""} ${issue.message}`);
    }
  }
  return report.ok ? 0 : 1;
}

async function runEvalCommand(args: string[]): Promise<number> {
  const split = args.indexOf("--");
  const target = split === -1 ? [] : args.slice(split + 1);
  const flags = split === -1 ? args : args.slice(0, split);
  const fileIndex = flags.indexOf("--file");
  const file = fileIndex !== -1 ? flags[fileIndex + 1] : undefined;
  if (!file || target.length === 0) {
    console.error("  Usage: mcp-doctor eval [--json] --file <eval.json> -- <command> [args...]");
    return 1;
  }
  let evalFile;
  try {
    evalFile = await loadEvalFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`  Eval file not found: ${file}`);
      return 2;
    }
    console.error(`  Malformed eval file ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return 3;
  }
  let report;
  try {
    report = await runEval(target[0], target.slice(1), evalFile);
  } catch (error) {
    if (flags.includes("--json")) console.log(JSON.stringify({ file, tasks: [], pass: 0, fail: 0, error: error instanceof Error ? error.message : String(error) }));
    else console.error(`  Could not run the eval: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const pass = report.tasks.filter((task) => task.pass).length;
  const fail = report.tasks.length - pass;
  if (flags.includes("--json")) {
    console.log(JSON.stringify({ file, tasks: report.tasks, pass, fail }, null, 2));
  } else {
    const label = report.server ? `${report.server.name}@${report.server.version}` : target.join(" ");
    console.log(`  EVAL ${file} — ${label}\n`);
    for (const task of report.tasks) {
      const mark = task.pass ? "\x1b[32m✔\x1b[0m" : "\x1b[31m✘\x1b[0m";
      console.log(`  ${mark} ${task.name} — ${task.calls} call(s)`);
      if (task.error) console.log(`       ${task.error}`);
    }
    console.log(`\n  ${report.tasks.length} task(s), ${pass} pass, ${fail} fail`);
  }
  return fail === 0 ? 0 : 1;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  switch (command) {
    case "audit":
      await runAudit(args.slice(1));
      break;
    case "recommend":
      runRecommend(args.slice(1));
      break;
    case "agents":
      runAgents();
      break;
    case "score":
      process.exitCode = await runScore(args.slice(1));
      return;
    case "check":
      process.exitCode = await runCheck(args.slice(1));
      return;
    case "eval":
      process.exitCode = await runEvalCommand(args.slice(1));
      return;
    case "serve":
      startMcpServer();
      return; // serve runs indefinitely
    case "help":
    case "--help":
    case "-h":
    case undefined:
      console.log(formatHeader());
      console.log(HELP);
      break;
    default:
      console.log(`  Unknown command: ${command}`);
      console.log(HELP);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
