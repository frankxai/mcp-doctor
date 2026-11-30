import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scoreRemote } from '../dist/checker/score-remote.js';
import { startRemoteFixture } from './fixtures/remote-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'dist', 'cli.js');
const byId = (report) => Object.fromEntries(report.readiness.criteria.map((item) => [item.id, item]));

async function withFixture(mode, run) {
  const fixture = await startRemoteFixture(mode);
  try {
    return await run(fixture.url);
  } finally {
    await fixture.close();
  }
}

// spawnSync would block this process's event loop, so the in-process fixture could never answer.
function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args]);
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('a 2026-07-28 surface scores 10/10 readiness and full schema marks', () =>
  withFixture('good', async (url) => {
    const report = await scoreRemote(url);
    assert.equal(report.error, undefined);
    assert.equal(report.server.name, 'fixture');
    assert.equal(report.toolCount, 3);
    assert.equal(report.score.points, report.score.max);
    assert.equal(report.readiness.points, 10);
    assert.equal(report.readiness.max, 10);
    assert.deepEqual(report.readiness.criteria.filter((item) => item.points < 2).map((item) => item.id), []);
    assert.match(byId(report).discover.detail, /supportedVersions/);
  }));

test('a 2025-11-25 surface keeps the schema marks but scores 0/10 readiness', () =>
  withFixture('legacy', async (url) => {
    const report = await scoreRemote(url);
    assert.equal(report.score.points, report.score.max, 'tool surface is still graded');
    assert.equal(report.readiness.points, 0);
    const c = byId(report);
    assert.equal(c.discover.points, 0);
    assert.match(c.discover.detail, /-32601|Method not found/);
    assert.equal(c.resultType.points, 0);
    assert.match(c.resultType.detail, /tools\/list/);
    assert.equal(c.cacheable.points, 0);
    assert.equal(c.headers.points, 0);
    assert.equal(c.meta_version.points, 0);
  }));

test('discover using protocolVersions is 0 with the field named', () =>
  withFixture('wrong-field', async (url) => {
    const report = await scoreRemote(url);
    const discover = byId(report).discover;
    assert.equal(discover.points, 0);
    assert.match(discover.detail, /protocolVersions/);
    assert.match(discover.detail, /supportedVersions/);
  }));

test('a 5xx initialize fails closed at 0/10 with the error', () =>
  withFixture('error', async (url) => {
    const report = await scoreRemote(url);
    assert.equal(report.score, null);
    assert.equal(report.toolCount, 0);
    assert.equal(report.readiness.points, 0);
    assert.match(report.error, /HTTP 500/);
    assert.match(report.readiness.error, /HTTP 500/);
  }));

test('a server that never answers initialize times out instead of hanging', () =>
  withFixture('hang', async (url) => {
    const started = Date.now();
    const report = await scoreRemote(url, { timeoutMs: 300 });
    assert.equal(report.score, null);
    assert.equal(report.readiness.points, 0);
    assert.match(report.error, /no response within 300 ms/);
    assert.ok(Date.now() - started < 5000, 'returned on the deadline, not a hang');
  }));

test('cli score --url reports both scores in JSON', () =>
  withFixture('good', async (url) => {
    const run = await runCli(['score', '--json', '--url', url]);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.readiness.points, 10);
    assert.equal(report.score.percent, 100);
    assert.equal(report.url, url);
  }));

test('cli score --url on a legacy server still passes the schema gate but shows 0/10', () =>
  withFixture('legacy', async (url) => {
    const run = await runCli(['score', '--json', '--url', url]);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.readiness.points, 0);
    assert.equal(report.score.percent, 100);
  }));

test('cli score rejects a non-http --url as a usage error', () => {
  const run = spawnSync(process.execPath, [cli, 'score', '--url', 'ftp://example.com/mcp'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Usage/);
});

