import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, unlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '../lib/config.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detectAgents } from '../lib/agents.mjs';
import { applyInstall, planInstall, uninstallSteps } from '../lib/install.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'toa-grok-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: home, TOA_DIR: join(home, '.toa') };
  return { home, env, native: join(home, '.grok', 'skills', 'toa'), shared: join(home, '.agents', 'skills', 'toa') };
}

test('Grok Build detection respects GROK_HOME and finds the grok binary independently', (t) => {
  const { home, env } = fixture(t);
  const grok = () => detectAgents(env).find((a) => a.id === 'grok-build');
  assert.equal(grok().name, 'Grok Build');
  assert.equal(grok().installed, false);
  mkdirSync(join(home, '.grok'));
  assert.equal(grok().installed, true);
  assert.equal(grok().skillsDir, join(home, '.grok', 'skills'));
  env.GROK_HOME = join(home, 'work');
  assert.equal(grok().installed, false);
  writeFileSync(join(home, 'grok'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(grok().bins.grok, join(home, 'grok'));
  assert.equal(grok().installed, true);
  assert.equal(grok().skillsDir, join(env.GROK_HOME, 'skills'));
});

test('Grok Build installs in its own skills folder and honors dry runs and custom homes', (t) => {
  const { home, env, native, shared } = fixture(t);
  const ids = ['grok-build'];
  applyInstall(planInstall(ids, { env }), { dryRun: true });
  assert.ok(!existsSync(env.TOA_DIR) && !existsSync(native) && !existsSync(shared));
  applyInstall(planInstall(ids, { env }));
  assert.equal(readlinkSync(native), join(env.TOA_DIR, 'skill'));
  unlinkSync(native);
  env.GROK_HOME = join(home, 'work');
  const target = join(env.GROK_HOME, 'skills', 'toa');
  applyInstall(planInstall(ids, { env }));
  assert.equal(readlinkSync(target), join(env.TOA_DIR, 'skill'));
  assert.ok(!existsSync(native) && !existsSync(shared));
  assert.deepEqual(uninstallSteps(ids, { env }).map((s) => s.to), [target]);
  applyInstall(planInstall(ids, { env, copy: true }));
  assert.ok(lstatSync(target).isDirectory());
  applyInstall(planInstall(ids, { env, copy: true, host: 'https://example.org' }));
  assert.match(readFileSync(join(target, 'SKILL.md'), 'utf8'), /https:\/\/example.org\/projects.json/);
  assert.deepEqual(uninstallSteps(ids, { env }).map((s) => s.to), [target]);
  writeFileSync(join(target, 'notes'), 'keep');
  assert.deepEqual(uninstallSteps(ids, { env }), []);
});

test('Grok Build reuses the shared skill in either order and across installs', (t) => {
  for (const ids of [['grok-build', 'codex'], ['cline', 'grok-build']]) {
    const { env, native, shared } = fixture(t);
    const done = applyInstall(planInstall(ids, { env }));
    assert.equal(done.find((s) => s.agent === 'grok-build').op, 'shared');
    assert.equal(readlinkSync(shared), join(env.TOA_DIR, 'skill'));
    assert.deepEqual(uninstallSteps(ids, { env }).map((s) => s.to), [shared]);
    const again = applyInstall(planInstall(['grok-build'], { env, copy: true }));
    assert.equal(again.find((s) => s.agent === 'grok-build').op, 'shared');
    assert.equal(readlinkSync(shared), join(env.TOA_DIR, 'skill'));
    assert.ok(!existsSync(native));
    assert.ok(existsSync(join(shared, 'SKILL.md')));
  }
});

test('Grok Build never overwrites or uninstalls foreign folders and links', (t) => {
  for (const ids of [['grok-build'], ['codex', 'grok-build']]) {
    const { home, env, native, shared } = fixture(t);
    const target = ids.length === 1 ? native : shared;
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'SKILL.md'), 'personal');
    for (const copy of [true, false]) {
      const done = applyInstall(planInstall(ids, { env, copy }));
      assert.ok(done.find((s) => s.agent === 'grok-build').skipped);
      assert.equal(readFileSync(join(target, 'SKILL.md'), 'utf8'), 'personal');
      assert.deepEqual(uninstallSteps(ids, { env }), []);
    }
    rmSync(target, { recursive: true });
    symlinkSync(join(home, 'elsewhere'), target, 'dir');
    for (const copy of [true, false]) {
      applyInstall(planInstall(ids, { env, copy }));
      assert.equal(readlinkSync(target), join(home, 'elsewhere'));
      assert.deepEqual(uninstallSteps(ids, { env }), []);
      if (copy) mkdirSync(join(home, 'elsewhere')); // First dangling, then live.
    }
  }
});

test('noninteractive Grok install does not activate a subscription or reset other agents', (t) => {
  const { env } = fixture(t);
  const cli = fileURLToPath(new URL('../bin/toa-skill.mjs', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  run('install', '--agents', 'codex');
  const original = loadConfig(env);
  original.agents[0].name = 'existing';
  saveConfig(original, env);
  run('install', '--agents', 'grok-build');
  run('install', '--agents', 'grok-build');
  const cfg = loadConfig(env);
  assert.equal(cfg.agents[1].account, undefined);
  assert.equal(cfg.agents.length, 2);
  assert.deepEqual(cfg.agents[0], original.agents[0]);
  assert.equal(cfg.agents[1].run, false);
  assert.match(run('check', '--agent', 'grok-build', '--now'), /Confirm your Grok account/);
  assert.throws(() => run('run', '--now', '--agent', 'grok-build'));
});

test('installing Codex after Grok replaces only a managed duplicate link', (t) => {
  const { env, native, shared } = fixture(t);
  applyInstall(planInstall(['grok-build'], { env }));
  const steps = planInstall(['codex'], { env });
  applyInstall(steps, { dryRun: true });
  assert.ok(existsSync(native) && !existsSync(shared));
  applyInstall(steps);
  assert.ok(!existsSync(native) && existsSync(join(shared, 'SKILL.md')));
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, 'SKILL.md'), 'personal');
  const done = applyInstall(planInstall(['codex', 'grok-build'], { env }));
  assert.ok(done.find((s) => s.agent === 'grok-build').skipped);
  assert.equal(readFileSync(join(native, 'SKILL.md'), 'utf8'), 'personal');
});

test('a later shared install is registered without opting into the existing schedule', (t) => {
  const { env, native, shared } = fixture(t);
  const cli = fileURLToPath(new URL('../bin/toa-skill.mjs', import.meta.url));
  for (const id of ['grok-build', 'codex'])
    execFileSync(process.execPath, [cli, 'install', '--agents', id], { env });
  const cfg = loadConfig(env);
  assert.deepEqual(cfg.agents.map((a) => [a.agent, a.run]), [['grok-build', false], ['codex', false]]);
  assert.ok(!existsSync(native));
  assert.deepEqual(uninstallSteps(cfg.agents.map((a) => a.agent), { env }).map((s) => s.to), [shared]);
});

test('Grok and Codex skill folders can be aliases for the same directory', (t) => {
  const { home, env, native, shared } = fixture(t);
  applyInstall(planInstall(['grok-build'], { env }));
  mkdirSync(join(home, '.agents'));
  symlinkSync(join(home, '.grok', 'skills'), join(home, '.agents', 'skills'), 'dir');
  applyInstall(planInstall(['codex', 'grok-build'], { env }));
  for (const target of [native, shared]) assert.ok(existsSync(join(target, 'SKILL.md')));
});

test('install leaves an unreadable configuration intact', (t) => {
  const { env, native } = fixture(t);
  const cli = fileURLToPath(new URL('../bin/toa-skill.mjs', import.meta.url));
  mkdirSync(env.TOA_DIR);
  const path = join(env.TOA_DIR, 'config.json');
  writeFileSync(path, '{"agents":');
  assert.throws(() => execFileSync(process.execPath, [cli, 'install', '--agents', 'grok-build'], { env, stdio: 'pipe' }));
  assert.equal(readFileSync(path, 'utf8'), '{"agents":');
  assert.ok(!existsSync(native));
});
