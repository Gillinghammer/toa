// The scheduled run: for each agent that should run, launch it headless with the TOA prompt, again and again,
// until it reports nothing to do, hits its usage limit, or reaches max_runs_per_window. State lives in ~/.toa/state.json.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { toaDir, loadConfig, loadState, saveState, expandHome } from './config.mjs';
import { agentById } from './agents.mjs';
import { grokEnv, RESET_MARGIN } from './grok.mjs';
import { checkAll } from './check.mjs';
import { tokenCounter, withTokenLine, fmtTokens } from './tokens.mjs';

export const NOTHING = 'TOA: nothing to do';
export const LIMIT_RE = /(usage limit|rate limit|limit reached|limit will reset|hit your limit|out of (credits|usage)|quota (exceeded|exhausted)|429 Too Many|usage_limit_reached|5-hour limit|weekly limit)/i;
const SECRET_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|SESSION|COOKIE|DATABASE_URL|_DSN$)/i;
// gh needs its token when it's provided by env; API keys are dropped so CLIs use your subscription, not metered keys.
const KEEP = new Set(['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK']);

/** Environment for the agent: yours minus anything that looks like a secret, plus the per-subscription env. */
export function agentEnv(base, extra = {}, env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base)) if (KEEP.has(k) || !SECRET_RE.test(k)) out[k] = v;
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete out[k];
  for (const [k, v] of Object.entries(extra || {})) out[k] = expandHome(v, env);
  out.TOA_SCHEDULED = '1';
  return out;
}

export function runPrompt({ name, resetAt, state, cfg, root = '~/.toa', manual = false }) {
  const when = resetAt ? new Date(resetAt).toLocaleString() : 'unknown';
  const cur = state.current ? `Resume first: ${state.current.repo || state.current.project} issue ${state.current.issue || '?'} on branch ${state.current.branch || '?'} (last step: ${state.current.last_step || '?'}).` : 'No task in progress: pick one per your config.';
  return [
    `Use the TOA skill (${root}/skill/SKILL.md) in ${manual ? 'manual headless' : 'scheduled'} mode as agent "${name}".`,
    manual ? `Your Grok allowance resets at ${when}. Work on one task only.` : `Your weekly usage resets at ${when}. Spend what is left of it on TOA work, but don't rush: stopping mid-task is fine.`,
    cur,
    `Commit and push work in progress to your fork branch after every meaningful step, and keep ${root}/state.json current.`,
    'Open the PR only when the work is done and a separate self-review pass approves it: ready for review by default. Skip donor-signoff projects unless config submit is "ask"; with "ask", open drafts, leave attestation checkboxes for the user, and never mark a draft ready yourself.',
    cfg.max_prs_per_run ? `Open at most ${cfg.max_prs_per_run} pull request${cfg.max_prs_per_run > 1 ? 's' : ''} in this run; after that, update state.json and print "${NOTHING}".` : '',
    `If there is nothing useful to do, print "${NOTHING}" and stop.`,
    cfg.host ? `Curated list: ${cfg.host}/projects.json` : '',
  ].filter(Boolean).join('\n');
}

function lock(env, manual) {
  const p = join(toaDir(env), 'run.lock');
  mkdirSync(toaDir(env), { recursive: true });
  if (existsSync(p)) {
    const raw = readFileSync(p, 'utf8');
    if (!raw) return null;
    const { pid, guarded } = JSON.parse(raw);
    if (guarded) return null; // A dead runner can leave a Grok process behind.
    let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
    if (alive) return null;
    rmSync(p, { force: true });
  }
  try { writeFileSync(p, JSON.stringify({ pid: process.pid, guarded: manual, at: new Date().toISOString() }), { flag: 'wx' }); }
  catch (e) { if (e.code === 'EEXIST') return null; throw e; }
  return () => rmSync(p, { force: true });
}

function launch(cmd, args, { cwd, env, timeoutMs, logFile, agentId }) {
  return new Promise((resolve) => {
    let out = '';
    const tokens = tokenCounter(agentId);
    const group = agentId === 'grok-build' && process.platform !== 'win32';
    const child = spawn(cmd, args, { cwd, env, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (d) => { const s = d.toString(); out = (out + s).slice(-200000); appendFileSync(logFile, s); };
    child.stdout.on('data', (d) => { onData(d); tokens.push(d.toString()); });
    child.stderr.on('data', onData);
    let timedOut = false, forceTimer, interrupted = false;
    const terminate = () => {
      try { if (group && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {}
    };
    const interrupt = () => { interrupted = true; terminate(); };
    const signals = agentId === 'grok-build' ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : [];
    for (const sig of signals) process.on(sig, interrupt);
    const t = setTimeout(() => {
      timedOut = true;
      if (agentId === 'grok-build') terminate();
      else { child.kill('SIGTERM'); forceTimer = setTimeout(terminate, 10000); }
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(t);
      clearTimeout(forceTimer);
      for (const sig of signals) process.off(sig, interrupt);
    };
    child.on('error', (e) => { cleanup(); resolve({ code: -1, out: String(e), error: e, tokens: null }); });
    child.on('close', (code, signal) => { cleanup(); resolve({ code, signal, interrupted, timedOut, out, tokens: tokens.total(),
      ...(agentId === 'grok-build' && { grokResult: tokens.grokResult() }) }); });
  });
}

const prEntries = (st) => [...(st.done || []), ...(st.waiting || [])].filter((e) => e && e.pr);

/**
 * Adds a run's tokens to the totals. A run that opened PRs credits them with everything spent since the previous PR
 * (split evenly), so over time the PR token lines add up to what was donated, including work that never became a PR.
 */
export function creditTokens(st, tokens, fresh) {
  st.tokens = { total: 0, since_last_pr: 0, ...(st.tokens || {}) };
  if (typeof tokens === 'number') { st.tokens.total += tokens; st.tokens.since_last_pr += tokens; }
  if (!fresh.length || !st.tokens.since_last_pr) return [];
  const each = Math.round(st.tokens.since_last_pr / fresh.length);
  st.tokens.since_last_pr = 0;
  for (const e of fresh) e.tokens = each;
  return fresh;
}

const ghSync = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8' }); return r.status === 0 ? r.stdout : null; };

/**
 * Adds (or updates) the "Tokens donated via TOA" line at the end of the PR body. Uses the REST API: `gh pr edit`
 * fails on older gh versions because it still queries the retired Projects (classic) API.
 */
export function annotatePR(url, tokens, { gh = ghSync, env = process.env } = {}) {
  const m = String(url).match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/);
  if (!m) return false;
  const path = `repos/${m[1]}/pulls/${m[2]}`;
  const body = gh(['api', path, '--jq', '.body // ""']);
  if (body == null) return false;
  const file = join(toaDir(env), 'pr-body.md');
  writeFileSync(file, withTokenLine(body, tokens));
  return gh(['api', '-X', 'PATCH', path, '-F', `body=@${file}`, '--silent']) != null;
}

/** Run everything that's due. Options: dryRun (print, don't launch), only (agent name), now, launcher (for tests). */
export async function runDue({ env = process.env, dryRun = false, only = null, manual = false, log = console.log, launcher = launch, gh = ghSync, now } = {}) {
  const cfg = loadConfig(env);
  const release = dryRun ? () => {} : lock(env, manual);
  if (!release) { log('TOA run locked. Verify the previous job has stopped before clearing run.lock.'); return []; }
  const results = [];
  try {
    const checks = await checkAll(cfg, loadState(env, manual), { env, now, only, manual });
    for (const c of checks) {
      log(`${c.name}: ${c.run ? 'run' : 'skip'} (${c.reason})`);
      if (!c.run) { results.push(c); continue; }
      const agentCfg = cfg.agents.find((a) => a.name === c.name);
      const def = agentById(agentCfg.agent);
      const grok = def.id === 'grok-build';
      if (grok && !manual) throw new Error('Grok Build requires an explicit manual request');
      const cwd = expandHome(cfg.workdir, env);
      const logDir = join(toaDir(env), 'logs');
      if (!dryRun) { mkdirSync(cwd, { recursive: true }); mkdirSync(logDir, { recursive: true }); }
      let runs = 0, stop = null;
      while (!stop && runs < (manual ? 1 : cfg.max_runs_per_window || 8)) {
        const state = loadState(env, grok);
        let timeoutMs = (cfg.run_timeout_minutes || 90) * 60000;
        const root = grok ? resolve(toaDir(env)) : undefined;
        let prompt = runPrompt({ name: c.name, resetAt: c.resetAt, state, cfg, root, manual });
        let childEnv = agentEnv(env, agentCfg.env, env);
        if (grok) {
          const live = loadConfig(env);
          if (JSON.stringify(live) !== JSON.stringify(cfg)) { stop = 'Grok configuration changed'; log('  ' + stop); break; }
          const [fresh] = await checkAll(live, state, { env, now, only: c.name, manual });
          if (!fresh?.run || fresh.name !== c.name || fresh.agent !== def.id || fresh.usage.account !== c.usage.account || fresh.resetAt !== c.resetAt ||
              JSON.stringify(loadConfig(env)) !== JSON.stringify(cfg)) {
            stop = fresh?.run === false ? fresh.reason : 'Grok account, configuration or period changed';
            log(`  stopped: ${stop}`);
            break;
          }
          timeoutMs = Math.min(timeoutMs, c.resetAt - (now ?? Date.now()) - RESET_MARGIN);
          if (timeoutMs <= 0) { stop = 'Grok reset imminent'; break; }
          childEnv = { ...grokEnv(agentCfg, env, true), TOA_DIR: root, TOA_GROK_RUN: '1' };
          prompt += `\nUse ${root} in place of ~/.toa throughout the skill, including config.json. Stop if missing.` +
            '\nFinish and save progress before ' + new Date((now ?? Date.now()) + timeoutMs).toISOString() + '.' +
            '\nSave any checkpoint before stopping. Use a fresh native subagent on the same included Grok model for independent review. No other CLI sessions, paid tools, keys or billing changes.';
          c.usage = fresh.usage;
        }
        const args = def.headless.args(prompt, agentCfg, c.usage);
        if (dryRun) { log(`  would run in ${cwd}: ${def.headless.bin} ${args.map((a) => (a.includes(' ') ? JSON.stringify(a.slice(0, 60) + (a.length > 60 ? '…' : '')) : a)).join(' ')}`); stop = 'dry-run'; break; }
        runs++;
        const known = new Set(prEntries(state).map((e) => e.pr));
        const logFile = join(logDir, `${c.name}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
        // Reserve before launch, even if the runner is killed before collecting output.
        const windowReset = c.resetAt ? new Date(c.resetAt).toISOString() : null;
        const previous = state.runs?.[c.name];
        const attempt = previous?.window_reset === windowReset ? (previous.runs_this_window || 0) + 1 : 1;
        if (grok) {
          state.runs[c.name] = { ...previous, window_reset: windowReset, runs_this_window: attempt,
            last_run: new Date().toISOString(), last_result: 'launching' };
          saveState(state, env);
        }
        const r = await launcher(def.headless.bin, args, { cwd, env: childEnv, timeoutMs, logFile, agentId: def.id });
        const st = loadState(env, grok);
        const reservation = st.runs?.[c.name];
        if (grok && (reservation?.window_reset !== windowReset || reservation.runs_this_window !== attempt))
          throw new Error('Grok launch record lost. Reconcile state.json before continuing.');
        const report = r.grokResult?.reply || (r.grokResult && r.code === 0 ? '' : r.out.slice(-4000));
        if (grok && (r.timedOut || r.signal || r.interrupted)) stop = 'Grok interrupted';
        else if (grok && LIMIT_RE.test(report)) stop = 'Grok throttled, recheck allowance next time';
        else if (grok && r.grokResult && r.grokResult.terminal !== 'end') stop = 'Grok failed or incomplete';
        else if (grok ? r.code === 0 && report.trim() === NOTHING : r.out.includes(NOTHING)) stop = 'nothing to do';
        else if (!grok && LIMIT_RE.test(r.out.slice(-4000))) stop = 'usage limit reached';
        else if (r.code !== 0 && !r.signal) stop = `exited with ${r.code}`;
        else if (grok && r.tokens == null) stop = 'Grok usage incomplete';
        else if (manual) stop = 'manual task finished';
        const credited = grok && r.tokens == null ? [] : creditTokens(st, r.tokens, prEntries(st).filter((e) => !known.has(e.pr)));
        for (const e of credited) log(`  ${annotatePR(e.pr, e.tokens, { gh, env }) ? 'added' : 'could not add'} "about ${fmtTokens(e.tokens)} tokens" to ${e.pr}`);
        st.runs = st.runs || {};
        const prev = st.runs[c.name] || {};
        st.runs[c.name] = { ...prev, last_run: new Date().toISOString(), last_result: stop || 'continue', window_reset: windowReset,
          runs_this_window: attempt,
          ...(stop === 'usage limit reached' || stop === 'nothing to do' ? { spent_until: c.resetAt ? new Date(c.resetAt).toISOString() : null } : {}) };
        saveState(st, env);
        log(`  run ${runs}: ${stop || 'finished a step, continuing'}${typeof r.tokens === 'number' ? `, ${fmtTokens(r.tokens)} tokens` : ''} (log: ${logFile})`);
      }
      results.push({ ...c, run: runs > 0 || stop === 'dry-run', runs, stop });
      if (stop === 'Grok interrupted') break;
    }
  } finally { release(); }
  return results;
}
