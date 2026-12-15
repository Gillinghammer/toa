// Should a configured agent run now? Inside the window before its weekly reset, with usage left, and not already spent this week.
import { RESET_MARGIN } from './grok.mjs';
import { expandHome } from './config.mjs';
import { existsSync } from 'node:fs';
import { usageFor } from './usage.mjs';
import { agentById, which } from './agents.mjs';

export function decide({ usage, cfg, agentCfg, state = {}, now = Date.now(), manual = false }) {
  const reset = usage?.weekly?.resetAt;
  const used = usage?.weekly?.used;
  const hours = Number(cfg.window_hours) || 24;
  const spent = state.runs?.[agentCfg.name]?.spent_until;
  if (!reset) return { run: false, reason: usage?.note || 'reset time unknown' };
  if (agentCfg.agent === 'grok-build') {
    if (!manual) return { run: false, reason: 'Grok Build requires --now' };
    if (usage.source !== 'grok-acp' || usage.stale !== false || !Number.isFinite(usage.at) ||
        usage.at > now || now - usage.at >= RESET_MARGIN || !Number.isFinite(reset) ||
        !Number.isFinite(used) || used < 0 || used > 100 || !usage.account)
      return { run: false, reason: 'Refresh Grok allowance' };
    if (agentCfg.account !== usage.account)
      return { run: false, reason: 'Grok account changed or missing. Run setup again' };
    if (![cfg.stop_at_percent, cfg.run_timeout_minutes].every((v) => Number.isFinite(v) && v > 0) ||
        cfg.stop_at_percent > 100 || !Number.isSafeInteger(cfg.max_runs_per_window) || cfg.max_runs_per_window < 1)
      return { run: false, reason: 'Invalid Grok run limits' };
    if (reset - now <= RESET_MARGIN) return { run: false, reason: 'Too close to Grok reset' };
    if (used >= cfg.stop_at_percent) return { run: false, reason: 'Grok stop threshold reached' };
    const prev = state.runs?.[agentCfg.name];
    if (prev && (!Number.isSafeInteger(prev.runs_this_window) || prev.runs_this_window < 1 ||
        !Number.isFinite(Date.parse(prev.window_reset)) || prev.last_result === 'launching' ||
        (Date.parse(prev.window_reset) > now && Date.parse(prev.window_reset) !== reset)))
      return { run: false, reason: 'Reconcile the previous Grok run or changed reset before continuing' };
    if (prev?.window_reset === new Date(reset).toISOString() && prev.runs_this_window >= cfg.max_runs_per_window)
      return { run: false, reason: 'Grok launch limit reached for this period' };
    return { run: true, reason: `Grok ${usage.period} allowance: ${100 - used}% left`, resetAt: reset, used };
  }
  const left = (reset - now) / 3600000;
  if (left <= 0) return { run: false, reason: 'reset already passed' };
  if (left > hours) return { run: false, reason: `weekly reset in ${left.toFixed(1)}h, outside your ${hours}h window`, resetAt: reset };
  if (spent && Date.parse(spent) >= reset) return { run: false, reason: 'usage already spent for this window', resetAt: reset };
  if (typeof used === 'number' && used >= (cfg.stop_at_percent ?? 98)) return { run: false, reason: `weekly usage at ${used}%`, resetAt: reset };
  return { run: true, reason: `weekly reset in ${left.toFixed(1)}h${typeof used === 'number' ? `, ${Math.round(100 - used)}% left` : ', usage unknown (will run until the CLI reports its limit)'}`, resetAt: reset, used };
}

export async function checkAll(cfg, state, opts = {}) {
  const out = [];
  const env = opts.env || process.env;
  const agents = cfg.agents || [];
  const selected = agents.filter((a) => !opts.only || [a.name, a.agent].includes(opts.only));
  if (opts.manual && (!opts.only || selected.length !== 1 || selected[0].agent !== 'grok-build'))
    throw new Error('Use --now with --agent and one unique Grok Build name');
  for (const a of selected) {
    const grok = a.agent === 'grok-build';
    if (!opts.manual && (grok || !a.enabled || a.run === false)) continue;
    const def = agentById(a.agent);
    const skip = (reason) => out.push({ name: a.name, agent: a.agent, run: false, reason });
    if (!a.enabled) { skip('Agent disabled'); continue; }
    if (agents.some((b) => b !== a && b.name === a.name)) { skip('Duplicate TOA agent name'); continue; }
    if (grok && agents.some((b) => b !== a && b.enabled && b.agent === a.agent && b.account && b.account === a.account)) {
      skip('Use only one Grok Build profile for this allowance'); continue;
    }
    if (!def?.headless) { skip('no headless mode; use it interactively'); continue; }
    if (grok && !a.account) { skip('Confirm your Grok account in TOA setup first'); continue; }
    if (!which(def.headless.bin, env)) { skip(`${def.headless.bin} not found on PATH`); continue; }
    const work = grok ? expandHome(cfg.workdir, env) : null;
    const usage = await usageFor(a, def, { ...opts, cwd: work && existsSync(work) ? work : undefined });
    out.push({ name: a.name, agent: a.agent, usage, ...decide({ usage, cfg, agentCfg: a, state, now: opts.now, manual: opts.manual }) });
  }
  return out;
}
