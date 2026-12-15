// Rough "tokens donated" figures. The runner counts what each headless run reports, and the line it adds to a PR body
// is what donatetokens.org/contributions sums up from public PRs. Shared by the runner and the Worker.
// We count new tokens only: input, cache writes and output. Cache reads are left out: every model call re-reads the
// whole conversation from the prompt cache, so they grow with the number of turns (95% of a typical run), not the work.
//   Claude Code (-p --output-format stream-json): the final `result` event's modelUsage, summed over models
//     (input + cache write + output, subagents included).
//   Codex (exec --json): every `turn.completed` usage event, uncached input (input - cached input) + output.
//   Grok Build (-p --output-format streaming-json): count the prompt aggregate on `end` or `error` once.
//     Headless input excludes both cache buckets. Grok's total has no separate term for reasoning.
// Other CLIs don't report usage, so their runs count as unknown (null).

const claudeTotal = (o) => {
  const per = o.modelUsage && Object.values(o.modelUsage);
  if (per?.length) return per.reduce((n, m) => n + (m.inputTokens || 0) + (m.outputTokens || 0) + (m.cacheCreationInputTokens || 0), 0);
  const u = o.usage || {};
  return (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
};

const grokTotal = (o) => {
  if (o.usage_is_incomplete || !o.usage) return null;
  const counts = [o.usage.input_tokens, o.usage.cache_creation_input_tokens, o.usage.output_tokens];
  if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  const total = counts.reduce((a, b) => a + b);
  return Number.isSafeInteger(total) ? total : null;
};

/** push() takes raw chunks, total() returns a number or null. Omit agentId to auto-detect the format. */
export function tokenCounter(agentId) {
  let buf = '', claude = null, codex = 0, sawCodex = false, grok = null;
  let reply = '', terminal;
  const accepts = (id) => !agentId || agentId === id;
  const line = (l) => {
    if (l[0] !== '{') return;
    let o; try { o = JSON.parse(l); } catch { return; }
    if (agentId === 'grok-build') {
      // Tool output can include the skill itself, complete with its stop phrase.
      if (o.type === 'tool_call') reply = '';
      if (o.type === 'text' && typeof o.data === 'string') reply = (reply + o.data).slice(-4000);
      if (o.type === 'error') reply = String(o.message || '');
      if (o.type === 'error' || o.type === 'end') terminal = o.type;
    }
    if (o.type === 'result' && accepts('claude-code') && (o.modelUsage || o.usage)) claude = (claude || 0) + claudeTotal(o);
    else if (o.type === 'turn.completed' && accepts('codex') && o.usage) {
      sawCodex = true;
      codex += Math.max(0, (o.usage.input_tokens || 0) - (o.usage.cached_input_tokens || 0)) + (o.usage.output_tokens || 0);
    } else if ((o.type === 'end' || o.type === 'error') && accepts('grok-build')) {
      // In auto-detect mode a generic error isn't enough to identify a Grok prompt.
      if (agentId || Number.isInteger(o.num_turns)) grok = grokTotal(o);
    }
  };
  return {
    grokResult() { return { reply, terminal }; },
    push(chunk) { buf += chunk; const parts = buf.split('\n'); buf = parts.pop(); for (const p of parts) line(p.trim()); },
    total() { if (buf) { line(buf.trim()); buf = ''; } return claude ?? (sawCodex ? codex : grok); },
  };
}

export const tokensFromOutput = (out, agentId) => { const c = tokenCounter(agentId); c.push(String(out ?? '')); return c.total(); };

export const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));

export const TOKEN_LINE = 'Tokens donated via TOA:';
const LINE_RE = /^Tokens donated via TOA: about ([\d.]+)([kM]?)\b.*$/m;

/** The PR body with exactly one token line at the end. */
export function withTokenLine(body, tokens) {
  const clean = String(body || '').replace(new RegExp(LINE_RE.source, 'gm'), '').replace(/\s+$/, '');
  return `${clean}\n\n${TOKEN_LINE} about ${fmtTokens(tokens)}\n`;
}

/** The token figure from a PR body, or null when it has no token line. */
export function parseTokenLine(body) {
  const m = String(body || '').match(LINE_RE);
  return m ? Math.round(Number(m[1]) * (m[2] === 'M' ? 1e6 : m[2] === 'k' ? 1e3 : 1)) : null;
}
