import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEvalFile, runEval } from '../dist/eval/run-eval.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const echo = path.join(here, 'fixtures', 'echo-server.mjs');
const cli = path.join(here, '..', 'dist', 'cli.js');

const run = (evalPath, extra = []) =>
  spawnSync(process.execPath, [cli, 'eval', ...extra, '--file', evalPath, '--', process.execPath, echo], { encoding: 'utf8' });

test('a passing eval exits 0 and the --json report carries per-task results', () => {
  const json = run(path.join(here, 'fixtures', 'echo-pass.eval.json'), ['--json']);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.fail, 0);
  assert.equal(report.pass, 1);
  assert.deepEqual(report.tasks, [{ name: 'echo round-trip', pass: true, calls: 2 }]);
  const human = run(path.join(here, 'fixtures', 'echo-pass.eval.json'));
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /echo round-trip — 2 call\(s\)/);
  assert.match(human.stdout, /1 task\(s\), 1 pass, 0 fail/);
});

test('a failing verifier fails the task, records the error text and exits 1', () => {
  const json = run(path.join(here, 'fixtures', 'echo-fail.eval.json'), ['--json']);
  assert.equal(json.status, 1);
  const report = JSON.parse(json.stdout);
  assert.equal(report.pass, 0);
  assert.equal(report.fail, 1);
  assert.equal(report.tasks[0].pass, false);
  assert.equal(report.tasks[0].calls, 1);
  assert.match(report.tasks[0].error, /expected/);
});

test('a tool error (isError result) fails the task fail-closed', async () => {
  const evalFile = parseEvalFile(JSON.stringify({
    tasks: [
      {
        name: 'unknown tool',
        calls: [{ tool: 'echo_missing', args: {} }],
        verifier: { type: 'javascript', expression: "assert.equal(results[0].structuredContent.message, 'x');" },
      },
    ],
  }));
  const report = await runEval(process.execPath, [echo], evalFile);
  assert.equal(report.tasks[0].pass, false);
  assert.match(report.tasks[0].error, /unknown tool echo_missing/);
});

test('a malformed eval file exits 3', () => {
  const result = run(path.join(here, 'fixtures', 'echo-malformed.eval.json'));
  assert.equal(result.status, 3);
  assert.match(result.stderr, /Malformed eval file/);
});

test('a missing eval file exits 2', () => {
  const result = run(path.join(here, 'fixtures', 'no-such-eval.eval.json'));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Eval file not found/);
});
