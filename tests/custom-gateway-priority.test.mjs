#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-custom-gw-'));
process.env.NOVELSTUDIO_DATA_DIR = path.join(tmpDir, 'data');
process.env.NOVELSTUDIO_DSH_HOME = path.join(tmpDir, 'dsh-home');
fs.mkdirSync(path.join(tmpDir, 'dsh-home', 'profiles', 'novel'), { recursive: true });
fs.writeFileSync(
  path.join(tmpDir, 'dsh-home', 'profiles', 'novel', 'cordis.patch.yml'),
  [
    '- id: agent-default-model',
    '  config:',
    '    provider: local-proxy',
    "    model: 'ag/gemini-4-hydrogen-tiered-xhigh(xhigh)'",
    '',
  ].join('\n'),
  'utf8',
);

const { runHarnessTaskWithProgress, dshProfilePatchPath } = await import('../harness.js');
const { DEFAULT_PROVIDER, resolveDefaultSelection, buildModelOverridePatch } = await import('../ai/task-settings.mjs');
const { PURPOSES, setRoute, resolveRoute } = await import('../ai/model-broker/routing.mjs');
const { MODELS } = await import('../ai/policy.mjs');

// 1. Profile patch resolution picks local-proxy + custom model
const patchYaml = fs.readFileSync(dshProfilePatchPath(), 'utf8');
const sel = resolveDefaultSelection({ profilePatchYaml: patchYaml });
assert.equal(sel.provider, 'local-proxy');
assert.equal(sel.model, 'ag/gemini-4-hydrogen-tiered-xhigh(xhigh)');
assert.notEqual(sel.provider, DEFAULT_PROVIDER);

const patchOut = buildModelOverridePatch({ provider: sel.provider, model: sel.model, reasoningEffort: 'high' });
assert.match(patchOut, /provider: 'local-proxy'/);
assert.match(patchOut, /model: 'ag\/gemini-4-hydrogen-tiered-xhigh\(xhigh\)'/);

// 2. Model regex allows '/', ':', '(', ')' while still rejecting whitespace/quotes/newlines
await assert.rejects(
  () => runHarnessTaskWithProgress('test', { model: "bad'model", reasoningEffort: 'high' }),
  /非法模型名/,
);
await assert.rejects(
  () => runHarnessTaskWithProgress('test', { model: 'bad model', reasoningEffort: 'high' }),
  /非法模型名/,
);
await assert.rejects(
  () => runHarnessTaskWithProgress('test', {
    model: 'ag/gemini-4-hydrogen-tiered-xhigh(xhigh)',
    reasoningEffort: 'invalid_effort_marker',
  }),
  /非法思考强度/,
);
await assert.rejects(
  () => runHarnessTaskWithProgress('test', {
    model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
    reasoningEffort: 'invalid_effort_marker',
  }),
  /非法思考强度/,
);

// 3. ModelBroker routes custom gateway cleanly when multiple configs exist
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE api_configs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL, base_url TEXT NOT NULL, api_key TEXT NOT NULL,
    model TEXT NOT NULL, temperature REAL NOT NULL DEFAULT 0.8, max_tokens INTEGER NOT NULL DEFAULT 4096
  );
  CREATE TABLE model_routes (
    work_id INTEGER NOT NULL DEFAULT 0, purpose TEXT NOT NULL,
    api_config_id INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (work_id, purpose)
  );
`);
db.prepare('INSERT INTO api_configs (name, base_url, api_key, model) VALUES (?, ?, ?, ?)').run(
  'Local Proxy', 'http://localhost:20128/v1', 'sk-test', 'ag/gemini-4-hydrogen-tiered-xhigh(xhigh)',
);
db.prepare('INSERT INTO api_configs (name, base_url, api_key, model) VALUES (?, ?, ?, ?)').run(
  'Backup', 'https://api.deepseek.com', 'sk-ds', MODELS.fast,
);
for (const purpose of PURPOSES) {
  setRoute(db, { workId: 0, purpose, apiConfigId: 1 });
  const r = resolveRoute(db, { workId: 3, purpose });
  assert.equal(r.ok, true);
  assert.equal(r.config.model, 'ag/gemini-4-hydrogen-tiered-xhigh(xhigh)');
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('custom-gateway-priority.test.mjs: PASS');
