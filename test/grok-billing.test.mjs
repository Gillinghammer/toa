import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { grokEnv, grokSnapshot, grokUsage } from '../lib/grok.mjs';
import { usageFor } from '../lib/usage.mjs';
import { agentById } from '../lib/agents.mjs';
import { decide } from '../lib/check.mjs';
import { runDue } from '../lib/run.mjs';
import { defaultConfig, agentConfig, loadState, loadConfig, saveConfig, saveState, statePath } from '../lib/config.mjs';

// Synthetic ACP replies following xai-grok-shell/src/extensions/billing.rs.
const now = Date.parse('2026-12-14T12:00:00Z');
const currentPeriod = { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-08T00:00:00Z', end: '2026-12-15T00:00:00Z' };
const config = { currentPeriod, creditUsagePercent: 42.5, prepaidBalance: {}, isUnifiedBillingUser: true };
const identity = { auth_mode: 'Oidc', email: 'Owner@example.invalid', is_team_principal: false, backend_billed: false };
const model = 'grok-4.5';
const snapshot = (overrides = {}) => grokSnapshot({ identity, model, meter: { config }, topup: {}, ...overrides }, now);
const withConfig = (changes) => snapshot({ meter: { config: { ...config, ...changes } } });
function skipped(result) {
  assert.equal(result.stale, true);
  assert.equal(result.weekly, null);
  assert.ok(result.note);
}

test('Grok billing reads the actual weekly or monthly period without exposing the email', () => {
  const s = snapshot();
  assert.equal(s.stale, false);
  assert.equal(s.source, 'grok-acp');
  assert.equal(s.period, 'weekly');
  assert.deepEqual(s.weekly, { used: 42.5, resetAt: Date.parse(currentPeriod.end) });
  assert.match(s.account, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(s), /example.invalid/i);
  assert.equal(snapshot({ identity: { ...identity, email: identity.email.toLowerCase() } }).account, s.account);
  assert.notEqual(snapshot({ identity: { ...identity, email: 'other@example.invalid' } }).account, s.account);
  const monthly = withConfig({ currentPeriod: { ...currentPeriod, type: 'USAGE_PERIOD_TYPE_MONTHLY', start: '2026-11-15T00:00:00Z' } });
  assert.equal(monthly.period, 'monthly');
  assert.deepEqual(monthly.weekly, s.weekly);
});

test('Grok billing requires an individual subscription identity and an included model', () => {
  for (const changes of [{ auth_mode: 'ApiKey' }, { is_team_principal: true }, { is_team_principal: undefined },
    { backend_billed: true }, { backend_billed: undefined }, { email: '' }, { email: ' ' }, { email: 42 }]) {
    skipped(snapshot({ identity: { ...identity, ...changes } }));
  }
  for (const value of [undefined, 'custom', 'grok-99.9', [model]]) skipped(snapshot({ model: value }));
});

test('Grok billing blocks a stale meter or a different account even for an explicit run', () => {
  const usage = snapshot();
  const cfg = defaultConfig();
  const agentCfg = agentConfig('grok-build', { account: usage.account, run: true });
  const allowed = (reading, manual) => decide({ usage: reading, cfg, agentCfg, now, manual }).run;
  const other = snapshot({ identity: { ...identity, email: 'other@example.invalid' } });
  for (const manual of [true, false]) {
    assert.equal(allowed(usage, manual), manual);
    assert.equal(allowed(other, manual), false);
    assert.equal(allowed({ ...usage, at: now - 5 * 60000 }, manual), false);
    assert.equal(allowed({ ...usage, at: now + 1 }, manual), false);
  }
});

test('Grok billing rejects stale, future, oversized and malformed usage periods or percentages', () => {
  skipped(snapshot({ meter: null }));
  for (const change of [{ end: new Date(now).toISOString() }, { start: '2026-12-14T13:00:00Z' },
    { start: '2026-11-01T00:00:00Z' }, { end: 'bad' }, { type: 'daily' }, { type: 'constructor' }]) {
    skipped(withConfig({ currentPeriod: { ...currentPeriod, ...change } }));
  }
  for (const creditUsagePercent of [undefined, null, '42', NaN, -1, 101]) skipped(withConfig({ creditUsagePercent }));
});

test('Grok billing rejects prepaid, on-demand and unverified plans', () => {
  assert.equal(withConfig({ prepaidBalance: { val: 0 } }).stale, false);
  for (const prepaidBalance of [undefined, null, [], { val: -1 }, { val: 1 }, { val: '0' }]) skipped(withConfig({ prepaidBalance }));
  for (const isUnifiedBillingUser of [false, undefined]) skipped(withConfig({ isUnifiedBillingUser }));
  skipped(snapshot({ meter: { config, on_demand_enabled: true } }));
  skipped(snapshot({ meter: { config, on_demand_enabled: 'false' } }));
  skipped(withConfig({ onDemandCap: { val: 500 } }));
  skipped(withConfig({ onDemandUsed: { val: 1 } }));
});

test('Grok billing distinguishes disabled auto top-up from an unknown or active rule', () => {
  for (const topup of [{}, { rule: { enabled: false } }, { rule: { topupAmount: { val: 500 }, minBeforeHittingSl: {} } }]) {
    assert.equal(snapshot({ topup }).stale, false);
  }
  for (const topup of [undefined, null, [], { raw: 'failed' }, { rule: { enabled: true } },
    { rule: { enabled: 'false' } }, { rule: { topupAmount: 'bad' } }]) skipped(snapshot({ topup }));
});

// The temporary PATH contains only this stub. Record the exact CLI and ACP requests, including any unexpected prompt.
function fakeGrok(t) {
  const home = mkdtempSync(join(tmpdir(), 'toa-grok-billing-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: home };
  const path = join(home, 'config.toml');
  const info = { grokVersion: '1.0.46', configSources: { layers: [{ path }] } };
  const replies = {
    initialize: { authMethods: [{ id: 'cached_token' }], _meta: { modelState: { currentModelId: model } } },
    authenticate: { _meta: identity }, '_x.ai/billing': { config }, '_x.ai/auto-topup-rule': {},
  };
  writeFileSync(path, '');
  writeFileSync(join(home, 'grok'), `#!${process.execPath}
    const fs = require('node:fs');
    const { info, replies } = JSON.parse(fs.readFileSync('fixture.json'));
    const record = (v) => fs.appendFileSync('calls', JSON.stringify(v) + '\\n');
    const command = process.argv.slice(2).join(' ');
    record(command);
    if (process.argv[2] === '-p') {
      record({ schedule: process.env.TOA_SCHEDULED, checked: process.env.TOA_GROK_RUN,
        leaked: !!(process.env.XAI_API_KEY || process.env.GROK_API_KEY) });
      console.log(JSON.stringify({ type: 'tool_call_update', rawOutput: 'TOA: nothing to do or weekly limit' }));
      console.log(JSON.stringify({ type: 'end', usage: { input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 2 } }));
    }
    if (command === 'inspect --json') console.log(JSON.stringify(info));
    if (command === 'agent stdio') require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      record({ method, params });
      const result = replies[method];
      console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32603, message: 'unavailable' } }) }));
    });
  `, { mode: 0o755 });
  const run = (agent = {}) => {
    writeFileSync(join(home, 'fixture.json'), JSON.stringify({ info, replies }));
    writeFileSync(join(home, 'calls'), '');
    return grokUsage(agent, { env, cwd: home, now });
  };
  const calls = () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { run, calls, info, path, replies, env };
}

test('Grok ACP checks billing with cached login only and never creates a session or prompt', async (t) => {
  const { run, calls, replies, env } = fakeGrok(t);
  assert.deepEqual(await run(), snapshot());
  assert.deepEqual(calls(), ['inspect --json', 'agent stdio',
    { method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { method: 'authenticate', params: { methodId: 'cached_token', _meta: { headless: true } } },
    { method: '_x.ai/billing', params: {} }, { method: '_x.ai/auto-topup-rule', params: {} }]);
  delete replies['_x.ai/auto-topup-rule'];
  skipped(await run());
  const manual = { usage: { reset: { weekday: 'tue', time: '00:00' } } };
  skipped(await usageFor(manual, agentById('grok-build'), { env, cwd: env.HOME, now }));
  replies.initialize.authMethods = [];
  skipped(await run());
  assert.equal(calls().at(-1).method, 'initialize');
});

test('Grok ACP checks CLI version, inherited environment, agent overrides and config before login', async (t) => {
  const { run, calls, info, path, env } = fakeGrok(t);
  const agent = { env: { GROK_HOME: '~/work' } };
  const creds = { ...env, GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture', SSH_AUTH_SOCK: 'fixture' };
  assert.deepEqual(grokEnv({}, creds), env);
  assert.deepEqual(grokEnv({}, creds, true), creds);
  assert.deepEqual(grokEnv(agent, { ...env, XAI_API_KEY: 'ignored', GROK_API_KEY: 'ignored', GROK_BASE_URL: 'ignored' }),
    { ...env, GROK_HOME: join(env.HOME, 'work') });
  for (const override of [{ args: ['-m', 'custom'] }, { env: { GROK_BASE_URL: 'ignored' } }]) {
    skipped(await run(override));
    assert.deepEqual(calls(), []);
  }
  writeFileSync(path, '[models]\ndefault = "grok-4.5"');
  assert.deepEqual(await run(agent), snapshot());
  for (const settings of ['api_key = ""', 'base_url = ""', 'env_key = ""', 'auth_provider_command = ""',
    'extra_headers = {}', 'env_http_headers = {}', 'query_params = {}', 'model.custom.name = "test"', 'models = { custom = {} }', '[model.custom]\nmodel = "grok-4.5"']) {
    writeFileSync(path, settings);
    skipped(await run(agent));
    assert.deepEqual(calls(), ['inspect --json']);
  }
  writeFileSync(path, '');
  info.grokVersion = '1.0.47';
  skipped(await run());
  info.grokVersion = '2.0.0';
  skipped(await run());
  assert.deepEqual(calls(), ['inspect --json']);
  info.grokVersion = '1.0.46';
  delete info.configSources;
  skipped(await run());
  assert.deepEqual(calls(), ['inspect --json']);
});

async function runner(t, overrides = {}) {
  const fixture = fakeGrok(t);
  const { env, run } = fixture;
  const { account } = await run();
  const agent = agentConfig('grok-build', { account, run: true });
  const cfg = { ...defaultConfig(), workdir: env.HOME, agents: [agent], ...overrides };
  saveConfig(cfg, env);
  const opts = { env: { ...env, XAI_API_KEY: 'drop', GROK_API_KEY: 'drop' },
    log: () => {}, now, gh: () => assert.fail('No external writes') };
  const manual = { only: 'grok-build', manual: true };
  const due = (extra) => runDue({ ...opts, ...extra });
  return { ...fixture, cfg, agent, due, manual };
}

test('Grok Build runs one manual job outside the window, with automation off and no inherited paid key', async (t) => {
  const { env, cfg, agent, due, manual, calls } = await runner(t, { window_hours: 1 });
  assert.deepEqual(await due(), []); // Even an old run:true cannot enroll Build in the schedule.
  agent.run = false;
  saveConfig(cfg, env);
  assert.deepEqual(await due(), []);
  assert.equal((await due({ ...manual, dryRun: true }))[0].stop, 'dry-run');
  assert.ok(!existsSync(statePath(env)));
  assert.equal((await due(manual))[0].stop, 'manual task finished');
  assert.equal(loadState(env).tokens.total, 37);
  const launches = calls().filter((s) => typeof s === 'string' && s.startsWith('-p '));
  assert.equal(launches.length, 1);
  assert.match(launches[0], /--model grok-4.5 --output-format streaming-json --permission-mode auto/);
  assert.deepEqual(calls().at(-1), { checked: '1', leaked: false });
});

test('Grok Build refuses an unconfirmed, ambiguous or disabled subscription', async (t) => {
  const { env, cfg, agent, due, manual } = await runner(t);
  for (const patch of [{ agents: [{ ...agent, account: null }] },
    { agents: [{ ...agent, enabled: false }] }, { agents: [agent, { ...agent, name: 'other' }] }]) {
    saveConfig({ ...cfg, ...patch }, env);
    assert.equal((await due({ ...manual, only: patch.agents?.length === 2 ? 'other' : manual.only }))[0].run, false);
  }
  for (const duplicate of [{ ...agent }, { ...agent, name: 'second' }, { ...agent, agent: 'codex' }]) {
    saveConfig({ ...cfg, agents: [agent, duplicate] }, env);
    await assert.rejects(due(manual), /unique/);
  }
  assert.ok(!existsSync(statePath(env)));
});

test('Grok Build serializes jobs, reserves before dispatch and enforces saved limits on restart', async (t) => {
  const { env, due, manual, agent } = await runner(t, { max_runs_per_window: 1 });
  const launcher = async (cmd, args, { timeoutMs }) => {
    assert.equal(timeoutMs, 90 * 60 * 1000);
    assert.equal(loadState(env).runs[agent.name].runs_this_window, 1);
    assert.deepEqual(await due(manual), []);
    return { code: 1, out: '429 Too Many Requests', tokens: null };
  };
  assert.match((await due({ ...manual, launcher }))[0].stop, /throttled/);
  const state = loadState(env);
  assert.equal(state.runs[agent.name].spent_until, undefined);
  assert.equal(state.tokens, undefined);
  assert.deepEqual(await due(), []);
  assert.match((await due(manual))[0].reason, /launch limit/);
});

test('Grok Build bounds each launch by the reset margin and can resume after a timeout', async (t) => {
  const { env, due, manual, agent } = await runner(t);
  const nearReset = Date.parse(currentPeriod.end) - 6 * 60000;
  const launcher = async (cmd, args, { timeoutMs }) => {
    assert.equal(timeoutMs, 60000);
    return { timedOut: true, out: 'TOA: nothing to do', tokens: null };
  };
  assert.match((await due({ ...manual, launcher, now: nearReset }))[0].stop, /interrupted/);
  assert.equal(loadState(env).runs[agent.name].spent_until, undefined);
  assert.equal((await due({ ...manual, dryRun: true, now: nearReset }))[0].stop, 'dry-run');
  assert.match((await due({ ...manual, now: nearReset + 60000 }))[0].reason, /too close/i);
});

test('Grok Build rechecks billing, account and reset on the next request', async (t) => {
  for (const change of ['paid', 'account', 'period']) {
    const { manual, run, replies, due } = await runner(t);
    let calls = 0;
    const launcher = async () => {
      assert.equal(++calls, 1);
      if (change === 'paid') replies['_x.ai/auto-topup-rule'] = { rule: { enabled: true } };
      if (change === 'account') replies.authenticate = { _meta: { ...identity, email: 'other@example.invalid' } };
      if (change === 'period') replies['_x.ai/billing'] = { config: { ...config,
        currentPeriod: { ...currentPeriod, end: '2026-12-15T01:00:00Z' } } };
      await run();
      return { code: 0, out: 'checkpoint', tokens: 7 };
    };
    await due({ ...manual, launcher });
    const [result] = await due({ ...manual, launcher });
    assert.equal(result.run, false);
    assert.equal(calls, 1);
    assert.match(result.reason, { paid: /paid/i, account: /account/i, period: /changed reset/i }[change]);
  }
});

test('Grok Build resumes a checkpoint, credits a reviewed fixture PR once, and stops on no work', async (t) => {
  const { env, manual, due } = await runner(t);
  const pr = 'https://github.com/fixture/example/pull/8';
  let calls = 0, patches = 0;
  const launcher = async (cmd, args) => {
    assert.match(args[1], /fresh native subagent/);
    const st = loadState(env);
    if (++calls === 1) {
      st.current = { repo: 'fixture/example', issue: 7, branch: 'fix/bounds', last_step: 'tests passed' };
      saveState(st, env);
      return { code: 0, out: 'checkpoint', tokens: 20 };
    }
    assert.match(args[1], /Resume first: fixture\/example issue 7 on branch fix\/bounds/);
    st.current = null;
    st.done.push({ pr });
    saveState(st, env);
    return { code: 0, out: 'TOA: nothing to do', tokens: 12 };
  };
  const gh = (args) => {
    if (args.includes('PATCH')) {
      patches++;
      const body = readFileSync(args.at(-2).slice('body=@'.length), 'utf8');
      assert.match(body, /Grok Build.*via TOA.*self-reviewed[\s\S]*about 32/);
      return '';
    }
    return 'AI disclosure: prepared autonomously with Grok Build via TOA, self-reviewed by the agent.';
  };
  for (let i = 0; i < 2; i++) assert.equal((await due({ ...manual, launcher, gh }))[0].runs, 1);
  assert.equal(patches, 1);
  assert.equal(loadState(env).done[0].tokens, 32);
  assert.deepEqual(await due(), []);
});

test('Grok Build fails closed after a crash, damaged state or a lost reservation', async (t) => {
  const { env, due, manual } = await runner(t);
  await assert.rejects(due({ ...manual, launcher: async () => { throw new Error('test crash'); } }), /test crash/);
  assert.match((await due(manual))[0].reason, /reconcile/i);
  writeFileSync(statePath(env), '{}');
  await assert.rejects(due(manual), /check TOA state/i);
  saveState({ current: null, done: [], waiting: [], runs: {} }, env);
  await assert.rejects(due({ ...manual, launcher: async () => {
    saveState({ ...loadState(env), runs: {} }, env);
    return { code: 0, out: 'done', tokens: 5 };
  } }), /record lost/i);
});

test('Grok Build uses the same alternate TOA directory for the prompt and the state', async (t) => {
  const { env, cfg, manual } = await runner(t);
  const custom = { ...env, TOA_DIR: join(env.HOME, 'other') };
  saveConfig({ ...cfg, submit: 'ask' }, custom);
  const launcher = async (cmd, args, options) => {
    assert.equal(options.env.TOA_DIR, custom.TOA_DIR);
    assert.ok(args[1].includes(join(custom.TOA_DIR, 'skill/SKILL.md')));
    assert.ok(args[1].includes(statePath(custom)));
    assert.equal(loadConfig(custom).submit, 'ask');
    return { code: 0, out: 'checkpoint', tokens: 5 };
  };
  await runDue({ ...manual, env: custom, launcher, now, log: () => {} });
  assert.equal(loadState(custom).tokens.total, 5);
  assert.ok(!existsSync(statePath(env)));
});
