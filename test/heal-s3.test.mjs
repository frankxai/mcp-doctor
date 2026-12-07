// S3 — the 2026-11-12 independent review's remaining finding 2, plus the
// receipt/messaging defects beside it.
//
// The principle under test: a server counts as dead only when its absence is a
// fact about the server, not a fact about the machine running the audit.
//
//   * relative command, exists under its project directory, absent under home:
//     healthy (it is launched where Claude Code launches it), never quarantined;
//   * bare command this audit's PATH does not hold: its own status, never death;
//   * command naming a path that exists in no candidate base: dead, and three
//     separate audits still reach the H1 precondition.
//
// Plus: receipt digests are salted per receipt and still verifiable; rollback
// names every server it restores; a stale temp file is never written through.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const cli = path.join(root, "dist", "cli.js");
const fixture = path.join(here, "fixtures", "health-probe.mjs");
const { saltedDigest } = await import(pathToFileURL(path.join(root, "dist", "heal", "types.js")).href);
const { writeArtifact } = await import(pathToFileURL(path.join(root, "dist", "heal", "types.js")).href);

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const strip = (text) => (text ?? "").replace(/\x1b\[[0-9;]*m/g, "");
const limit = { timeout: 120000 };

const healthyConfig = { type: "stdio", command: process.execPath, args: [fixture, "success"] };
const healthyText = JSON.stringify(healthyConfig);

/** A path that names no file on this machine, on any platform. */
const ABSENT = process.platform === "win32"
  ? "C:\\mcp-doctor-fixture-absent-binary\\missing.exe"
  : "/mcp-doctor-fixture-absent-binary/missing";

function envFor(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData"),
    LOCALAPPDATA: path.join(home, "LocalAppData"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    MCP_DOCTOR_HEAL_MIN_INTERVAL_MS: "0",
    ...extra,
  };
}

function makeHome(doc) {
  const home = mkdtempSync(path.join(tmpdir(), "mcp-doctor-s3-"));
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify(doc), "utf8");
  return home;
}

function run(home, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: envFor(home),
    cwd: home,
    encoding: "utf8",
    timeout: 110000,
  });
  return { ...result, out: strip(result.stdout), err: strip(result.stderr) };
}

const audit = (home) => run(home, ["audit"]);
const plan = (home) => run(home, ["heal", "--plan", "--config", path.join(home, ".claude.json")]);
const apply = (home) => run(home, ["heal", "--apply", "--config", path.join(home, ".claude.json")]);
const configText = (home) => readFileSync(path.join(home, ".claude.json"), "utf8");

function history(home) {
  const file = path.join(home, ".mcp-doctor", "failure-history.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, records: {} };
}
const recordFor = (home, server) => Object.values(history(home).records).find((record) => record.server === server);

function receiptNames(home) {
  return readdirSync(path.join(home, ".mcp-doctor", "heal")).filter((name) => name.endsWith(".json"));
}
const threeAudits = (home) => {
  for (let i = 0; i < 3; i++) assert.equal(audit(home).status, 0);
};

// ------------------------------------------------------ relative command

test("a relative command that resolves under its project directory is healthy, never quarantined", (t) => {
  // The reviewer's case 1: `./bin/node` in a project-scoped entry. Claude Code
  // launches from the project directory, so the entry is healthy there. The
  // doctor used to spawn it from whatever directory the audit ran in, call the
  // ENOENT `missing-command`, and quarantine a working server after three runs.
  const home = mkdtempSync(path.join(tmpdir(), "mcp-doctor-s3-rel-"));
  const projectDir = path.join(home, "proj");
  mkdirSync(projectDir, { recursive: true });
  const relative = path.relative(projectDir, process.execPath);
  if (!relative || path.isAbsolute(relative)) {
    t.skip("the node executable is not reachable by a relative path from a temp directory on this host");
    return;
  }

  const doc = {
    mcpServers: { healthy: healthyConfig },
    projects: {
      [projectDir]: {
        mcpServers: { "rel-server": { type: "stdio", command: relative, args: [fixture, "success"] } },
      },
    },
  };
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify(doc), "utf8");

  const first = audit(home);
  assert.equal(first.status, 0, first.err);
  assert.ok(first.out.includes("rel-server"), first.out);
  assert.ok(!first.out.includes("could not be started"), `the relative command must start from its project: ${first.out}`);
  assert.equal(first.out.match(/missing-command|command not on PATH/g), null, first.out);

  const second = audit(home);
  const third = audit(home);
  assert.equal(second.status, 0);
  assert.equal(third.status, 0);
  assert.equal(recordFor(home, "rel-server"), undefined, "a healthy project-relative server accumulates no failure history");

  const planned = plan(home);
  assert.equal(planned.status, 0, planned.out);
  assert.equal((planned.out.match(/H1 QUARANTINE-DEAD/g) ?? []).length, 0, "nothing is proposed for a working server");
  assert.equal(apply(home).status, 0);
  assert.deepEqual(JSON.parse(configText(home)), doc, "the project entry is untouched");
});

// ------------------------------------------------------ bare command

test("a bare command that is not on this audit's PATH is reported, never quarantined", () => {
  // The reviewer's case 2: `node` from a GUI launch, a scheduled task or an fnm
  // shell. Its absence from this PATH is a fact about the audit, not the server.
  const offPath = `mcp-doctor-pathless-fixture-${process.pid}`;
  const home = makeHome({
    mcpServers: {
      healthy: healthyConfig,
      offpath: { type: "stdio", command: offPath },
    },
  });

  const first = audit(home);
  assert.equal(first.status, 0, first.err);
  assert.ok(first.out.includes("not on this audit's PATH"), `the distinct condition must be visible: ${first.out}`);
  assert.ok(first.out.includes("command not on PATH"), first.out);
  assert.ok(!first.out.includes("1 broken"), `a PATH miss is not a broken server: ${first.out}`);

  threeAudits(home);
  assert.equal(recordFor(home, "offpath"), undefined, "a PATH miss is not failure evidence");

  const planned = plan(home);
  assert.equal(planned.status, 0, planned.out);
  assert.equal(apply(home).status, 0);
  assert.equal(configText(home), JSON.stringify({ mcpServers: { healthy: healthyConfig, offpath: { type: "stdio", command: offPath } } }));
});

// ------------------------------------------------------ genuinely absent

test("a command naming a path that exists in no base is still dead: three audits reach H1", () => {
  const doc = { mcpServers: { healthy: healthyConfig, gone: { type: "stdio", command: ABSENT } } };
  const home = makeHome(doc);

  threeAudits(home);
  const record = recordFor(home, "gone");
  assert.equal(record?.consecutiveFailures, 3, "three separate audits are three counted failures");
  assert.equal(record?.lastStatus, "missing-command");

  const planned = plan(home);
  assert.equal(planned.status, 1, planned.out);
  assert.equal((planned.out.match(/H1 QUARANTINE-DEAD/g) ?? []).length, 1);

  const applied = apply(home);
  assert.equal(applied.status, 2, applied.err || applied.out);
  const post = JSON.parse(configText(home));
  assert.equal(Object.prototype.hasOwnProperty.call(post.mcpServers, "gone"), false);
  assert.equal(post.quarantined[0].name, "gone");

  const id = receiptNames(home)[0].replace(/\.json$/, "");
  const rolled = run(home, ["heal", "--rollback", id, "--config", path.join(home, ".claude.json")]);
  assert.equal(rolled.status, 0, rolled.err || rolled.out);
  assert.equal(configText(home), JSON.stringify(doc), "byte-exact restore");
});

test("the report says which base a relative command was tried from", () => {
  const home = mkdtempSync(path.join(tmpdir(), "mcp-doctor-s3-base-"));
  const projectDir = path.join(home, "proj");
  mkdirSync(projectDir, { recursive: true });
  const doc = {
    mcpServers: { healthy: healthyConfig },
    projects: { [projectDir]: { mcpServers: { rel: { type: "stdio", command: "./bin/not-there" } } } },
  };
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify(doc), "utf8");

  const result = audit(home);
  assert.equal(result.status, 0, result.err);
  assert.ok(result.out.includes("does not exist"), result.out);
  assert.ok(result.out.includes(path.join(projectDir, "bin", "not-there")), `the project base must be named: ${result.out}`);
});

// ------------------------------------------------------ receipts (salt)

test("receipt value digests are salted per receipt, unguessable and still verifiable", () => {
  const secret = "hunter2";
  const doc = {
    mcpServers: {
      db: { type: "stdio", command: ABSENT, env: { DB_PASSWORD: secret } },
    },
  };
  const home = makeHome(doc);
  threeAudits(home);
  assert.equal(apply(home).status, 2);

  const receiptPath = path.join(home, ".mcp-doctor", "heal", receiptNames(home)[0]);
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(typeof receipt.salt, "string");
  assert.ok(receipt.salt.length >= 32, "the receipt carries its own salt");

  const ref = receipt.diff.removedEntries[0].values.find((value) => value.path === "env.DB_PASSWORD");
  assert.ok(ref, "the value is represented");
  assert.equal(ref.sha256, saltedDigest(receipt.salt, "env.DB_PASSWORD", JSON.stringify(secret)), "the recorded digest verifies against the salt");
  assert.notEqual(ref.sha256, sha256(JSON.stringify(secret)), "an unsalted wordlist lookup must not recover the value");
  assert.ok(!JSON.stringify(receipt).includes(secret), "the value itself is absent");

  const hole = receipt.reconstruction.removals[0].holes.find((entry) => entry.name === "db");
  assert.ok(hole, "the reconstruction keeps one digest per removed entry");
  assert.notEqual(hole.sha256, sha256(JSON.stringify(doc.mcpServers.db)), "the reconstruction digest is salted too");
  assert.equal(hole.sha256, saltedDigest(receipt.salt, "db", JSON.stringify(doc.mcpServers.db)));

  // The same value in a second receipt is not comparable: the salt is per receipt.
  const second = makeHome(doc);
  threeAudits(second);
  assert.equal(apply(second).status, 2);
  const otherReceipt = JSON.parse(readFileSync(path.join(second, ".mcp-doctor", "heal", receiptNames(second)[0]), "utf8"));
  const otherRef = otherReceipt.diff.removedEntries[0].values.find((value) => value.path === "env.DB_PASSWORD");
  assert.notEqual(otherReceipt.salt, receipt.salt, "each receipt gets its own salt");
  assert.notEqual(otherRef.sha256, ref.sha256, "a digest must not be comparable across receipts");

  // And the salted receipt still rolls back byte-exactly.
  const id = receiptNames(home)[0].replace(/\.json$/, "");
  const rolled = run(home, ["heal", "--rollback", id, "--config", path.join(home, ".claude.json")]);
  assert.equal(rolled.status, 0, rolled.err || rolled.out);
  assert.equal(configText(home), JSON.stringify(doc));
});

// ------------------------------------------------------ rollback messaging

test("rollback names every server it restores, not only the receipt's own", () => {
  const doc = {
    mcpServers: {
      healthy: healthyConfig,
      goneA: { type: "stdio", command: `${ABSENT}-a` },
      goneB: { type: "stdio", command: `${ABSENT}-b` },
    },
  };
  const home = makeHome(doc);
  threeAudits(home);
  assert.equal(apply(home).status, 2);
  assert.equal(receiptNames(home).length, 2, "one receipt per quarantined server");

  const id = receiptNames(home)[0].replace(/\.json$/, "");
  const rolled = run(home, ["heal", "--rollback", id, "--config", path.join(home, ".claude.json")]);
  assert.equal(rolled.status, 0, rolled.err || rolled.out);
  assert.ok(rolled.out.includes("servers restored: goneA, goneB"), `the other restored server must be named: ${rolled.out}`);
  assert.equal(configText(home), JSON.stringify(doc), "byte-exact restore is unchanged");
});

// ------------------------------------------------------ exclusive temp file

test("a stale temp file is never written through: create is exclusive", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mcp-doctor-s3-tmp-"));
  const target = path.join(dir, "artifact.json");
  const stale = `${target}.tmp-${process.pid}`;
  writeFileSync(stale, "STALE", "utf8");

  // A hard link is the sharpest portable probe: a non-exclusive create opens the
  // existing file and truncates the *inode*, so the sentinel sees the new bytes.
  // O_EXCL refuses the existing name, removes the debris and creates a new file.
  const sentinel = path.join(dir, "sentinel.txt");
  let hardLinked = true;
  try {
    linkSync(stale, sentinel);
  } catch {
    hardLinked = false;
  }

  writeArtifact(target, "{\"fresh\":true}", 0o600);
  assert.equal(readFileSync(target, "utf8"), "{\"fresh\":true}");
  assert.equal(existsSync(stale), false, "the temp file does not survive the write");
  if (hardLinked) assert.equal(readFileSync(sentinel, "utf8"), "STALE", "the stale file is replaced, never written through");
  if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600, "the artifact keeps its restrictive mode");
});
