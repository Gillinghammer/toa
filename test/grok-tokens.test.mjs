import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenCounter, tokensFromOutput } from '../lib/tokens.mjs';

// Synthetic Grok Build streaming-json events, following xai-org/grok-build's 14-headless-mode.md.
const usage = { input_tokens: 7210, cache_read_input_tokens: 41000, cache_creation_input_tokens: 23,
  output_tokens: 1893, reasoning_tokens: 412, total_tokens: 50126 };
const end = { type: 'end', stopReason: 'end_turn', sessionId: 'abc123', requestId: 'xyz789', num_turns: 7, usage };
const response = { type: 'usage', messageId: 'resp_1', stopReason: 'tool_use', usage: { input_tokens: 812, output_tokens: 45 } };
const stream = (...events) => events.map((e) => JSON.stringify(e)).join('\n');

test('Grok: count the final aggregate once, including cache writes and excluding cache reads', () => {
  const terminal = { ...end, modelUsage: { grok: { inputTokens: 7210, cacheReadInputTokens: 41000,
    cacheCreationInputTokens: 23, outputTokens: 1893, modelCalls: 7 } } };
  const out = stream(response, { type: 'text', data: 'done' }, terminal, terminal);
  const c = tokenCounter('grok-build');
  for (let i = 0; i < out.length; i += 7) c.push(out.slice(i, i + 7));
  assert.equal(c.total(), 7210 + 23 + 1893);
  assert.equal(tokensFromOutput(out), c.total());
});

test('Grok: a prompt error can report complete token counts even when cost is partial', () => {
  const error = { type: 'error', message: 'rate limit', num_turns: 7, cost_is_partial: true, usage };
  assert.equal(tokensFromOutput(stream(response, error), 'grok-build'), 7210 + 23 + 1893);
});

test('Grok: a complete cache-only response reports zero new tokens', () => {
  const cached = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0,
    cache_read_input_tokens: 41000, reasoning_tokens: 0, total_tokens: 41000 };
  assert.equal(tokensFromOutput(stream({ ...end, usage: cached }), 'grok-build'), 0);
});

test('Grok: missing, incomplete or malformed terminal usage stays unknown', () => {
  assert.equal(tokensFromOutput(stream(response, end).slice(0, -1), 'grok-build'), null);
  for (const event of [
    response, { ...end, usage: undefined }, { ...end, usage_is_incomplete: true },
    { type: 'error', message: 'cancelled', usage_is_incomplete: true, num_turns: 7, usage },
    { ...end, usage: {} }, { ...end, usage: { ...usage, input_tokens: '7210' } },
    { ...end, usage: { ...usage, output_tokens: -1 } },
  ]) assert.equal(tokensFromOutput(stream(response, event), 'grok-build'), null);
});

test('Grok: keep native terminal usage separate from other CLI streams', () => {
  const other = stream({ type: 'result', usage }, { type: 'turn.completed', usage });
  assert.equal(tokensFromOutput(other, 'grok-build'), null);
  assert.equal(tokensFromOutput(stream(end), 'codex'), null);
  assert.equal(tokensFromOutput(stream({ type: 'error', usage })), null);
});
