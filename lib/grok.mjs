// Grok Build 1.x exposes billing through its authenticated ACP client. No prompt,
// session creation, API key or cached bearer token is needed to read the meter.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expandHome } from './config.mjs';

export const RESET_MARGIN = 5 * 60000;
const HOUR = 3600000;

export function grokEnv(a, base, forRun = false) {
  const env = {};
  for (const k of ['HOME', 'USERPROFILE', 'USER', 'PATH', 'TMPDIR', 'SystemRoot', 'LOCALAPPDATA',
    'LANG', 'LC_ALL', 'GROK_HOME',
    ...(forRun ? ['GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK'] : [])]) {
    if (base[k]) env[k] = base[k];
  }
  if (a.env?.GROK_HOME) env.GROK_HOME = expandHome(a.env.GROK_HOME, base);
  return env;
}

async function billing(env, cwd) {
  const child = spawn('grok', ['agent', 'stdio'], { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  let id = 0;
  async function call(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    for (;;) {
      const { done, value } = await replies.next();
      if (done) throw new Error('ACP closed');
      const reply = JSON.parse(value);
      if (reply.id !== id || reply.method) continue;
      if (reply.error || !reply.result) throw new Error('ACP unavailable');
      return reply.result;
    }
  }
  try {
    const init = await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (!init.authMethods?.some((a) => a.id === 'cached_token')) throw new Error('No local session');
    const login = await call('authenticate', { methodId: 'cached_token', _meta: { headless: true } });
    const meter = await call('_x.ai/billing');
    const topup = await call('_x.ai/auto-topup-rule');
    return { identity: login._meta, model: init._meta?.modelState?.currentModelId, meter, topup };
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

const skip = (note) => ({ source: 'grok-acp', weekly: null, stale: true, note });
export function grokSnapshot({ identity, model, meter, topup }, now) {
  if (identity?.auth_mode !== 'Oidc' || typeof identity.email !== 'string' || !identity.email.trim() || identity.is_team_principal !== false ||
      identity.backend_billed !== false) return skip('Verify an individual Grok subscription login');
  if (typeof model !== 'string' || !['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5'].includes(model)) return skip('Choose an included Grok model');
  const c = meter?.config, period = c?.currentPeriod;
  const start = Date.parse(period?.start), resetAt = Date.parse(period?.end), used = c?.creditUsagePercent;
  const kind = period?.type === 'USAGE_PERIOD_TYPE_WEEKLY' ? 'weekly' :
    period?.type === 'USAGE_PERIOD_TYPE_MONTHLY' ? 'monthly' : null;
  if (!kind || !(start <= now && now < resetAt) || resetAt - start > (kind === 'weekly' ? 8 : 32) * 24 * HOUR ||
      !Number.isFinite(used) || used < 0 || used > 100) return skip('Missing or expired Grok allowance');
  // The upstream protobuf omits zero Cent.val and false Rule.enabled.
  // A successful empty rule response means disabled. An error is never a zero.
  const balance = c.prepaidBalance;
  const empty = (v) => v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length;
  const zero = (v) => empty(v) || v?.val === 0;
  const rule = topup?.rule;
  const cents = (v) => empty(v) || (Number.isSafeInteger(v?.val) && v.val >= 0);
  const disabled = empty(topup) || rule?.enabled === false ||
    (rule && rule.enabled === undefined && cents(rule.topupAmount) && cents(rule.minBeforeHittingSl));
  if (c.isUnifiedBillingUser !== true || !zero(balance) || !disabled ||
      [c.onDemandCap, c.onDemandUsed].some((v) => v !== undefined && !zero(v)) ||
      (meter.on_demand_enabled !== undefined && meter.on_demand_enabled !== false)) return skip('Paid Grok usage is possible or unverified. Check prepaid credit, auto top-up and plan type');
  const account = createHash('sha256').update(identity.email.toLowerCase()).digest('hex');
  return { source: 'grok-acp', at: now, period: kind, weekly: { used, resetAt }, model, account, stale: false };
}

export async function grokUsage(a, { env = process.env, cwd, now } = {}) {
  if (a.args != null || Object.keys(a.env || {}).some((k) => k !== 'GROK_HOME'))
    return skip('Grok supports only GROK_HOME overrides');
  try {
    const clean = grokEnv(a, env);
    const info = JSON.parse(execFileSync('grok', ['inspect', '--json'], {
      cwd, env: clean, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    }));
    // A per-model key or endpoint can override a perfectly valid subscription login.
    if (info.grokVersion !== '1.0.46' || !Array.isArray(info.configSources?.layers))
      return skip('Unverified Grok CLI version or configuration (tested with 1.0.46)');
    for (const layer of info.configSources.layers) {
      if (!layer.path || /api[_-]?key|env_key|base_url|auth_provider_command|api[_-]?token|extra_headers|env_http_headers|query_params|\[\s*['"]?model['"]?\s*[.\]]|\[\s*['"]?models['"]?\s*\.|^\s*['"]?models?['"]?\s*(?:\.|=\s*\{)|\\[uU][a-f0-9]{4}/im.test(readFileSync(layer.path, 'utf8')))
        return skip('Cannot verify subscription-only Grok settings');
    }
    return grokSnapshot(await billing(clean, cwd), now ?? Date.now());
  } catch {
    return skip('Grok subscription check unavailable. Check grok login and CLI compatibility');
  }
}
