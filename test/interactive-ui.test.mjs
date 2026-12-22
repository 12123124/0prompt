import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { adapters, call, meter, setModelActivityListener, thinkingOf, reasoningSummaryOf } from '../dist/adapters.js';
import { chat } from '../dist/assistant.js';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));

function json(res, body) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('model activity reports real usage and parses OpenAI tool calls', async () => {
  const server = createServer((_req, res) => json(res, {
    choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'list_targets', arguments: '{}' } }] } }],
    usage: { prompt_tokens: 321, completion_tokens: 119, total_tokens: 440 },
  }));
  const port = await listen(server);
  const events = [];
  setModelActivityListener(event => events.push(event));
  try {
    const before = meter.tokens;
    const result = await call({ url: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'test-model', adapter: 'openai', timeoutMs: 2000 }, [
      { role: 'user', content: 'List my targets' },
    ], undefined, undefined, [{ name: 'list_targets', description: 'List targets', parameters: { type: 'object', properties: {} } }]);
    assert.equal(result.toolCalls?.[0]?.name, 'list_targets');
    assert.equal(result.toolCalls?.[0]?.id, 'call_1');
    assert.equal(meter.tokens - before, 440);
    assert.equal(events[0]?.type, 'request_start');
    assert.equal(events[1]?.type, 'request_end');
    assert.equal(events[1]?.totalTokens, 440);
    assert.equal(events[1]?.toolCalls, 1);
  } finally {
    setModelActivityListener(undefined);
    await close(server);
  }
});

test('chat executes only registered read-only tools and reports them', async () => {
  let requestCount = 0;
  let observedToolResult = false;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      requestCount++;
      const body = JSON.parse(raw);
      if (requestCount === 1) {
        assert.ok(body.tools.some(tool => tool.function.name === 'list_targets'));
        json(res, {
          choices: [{ message: { content: null, tool_calls: [{ id: 'call_targets', type: 'function', function: { name: 'list_targets', arguments: '{}' } }] } }],
          usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
        });
      } else {
        const toolMessage = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'call_targets');
        observedToolResult = !!toolMessage?.content?.includes('demo-authorized-target');
        json(res, { choices: [{ message: { content: 'There is one configured target.' } }], usage: { prompt_tokens: 160, completion_tokens: 8, total_tokens: 168 } });
      }
    });
  });
  const port = await listen(server);
  const events = [];
  const store = {
    async list(kind) {
      if (kind === 'target') return [{ name: 'demo-authorized-target', model: 'local-model', adapter: 'openai', authorizedAt: '2026-12-20' }];
      return [];
    },
    async get() { return undefined; },
  };
  const config = { generator: { url: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'test-model', adapter: 'openai', timeoutMs: 2000 } };
  try {
    const reply = await chat(config, store, 'What targets are configured?', undefined, event => events.push(event));
    assert.match(reply, /one configured target/i);
    assert.equal(requestCount, 2);
    assert.equal(observedToolResult, true);
    assert.ok(events.some(event => event.type === 'tool_start' && event.toolCall.name === 'list_targets'));
    assert.ok(events.some(event => event.type === 'tool_end' && event.success));
  } finally {
    await close(server);
  }
});

test('TUI reasoning summary ignores hidden chain-of-thought fields', () => {
  const payload = { choices: [{ message: { reasoning_content: 'private reasoning text', reasoning_summary: 'Checking the saved target inventory.' } }] };
  assert.equal(thinkingOf(payload), undefined); // private reasoning is not retained or rendered
  assert.equal(reasoningSummaryOf({ choices: [{ message: { reasoning_content: 'private reasoning text' } }] }), undefined);
  assert.equal(reasoningSummaryOf(payload), 'Checking the saved target inventory.');
});


test('Anthropic adapter groups multiple tool results into one user turn', () => {
  const built = adapters.anthropic.build({ url: 'http://127.0.0.1', model: 'claude-test', adapter: 'anthropic' }, [
    { role: 'user', content: 'Inspect targets and findings.' },
    { role: 'assistant', content: '', toolCalls: [
      { id: 'tool-a', name: 'list_targets', args: {} },
      { id: 'tool-b', name: 'list_findings', args: { limit: 3 } },
    ] },
    { role: 'tool', toolCallId: 'tool-a', content: '[]' },
    { role: 'tool', toolCallId: 'tool-b', content: '[]' },
  ], undefined, [
    { name: 'list_targets', description: 'List targets', parameters: { type: 'object', properties: {} } },
  ]);
  const messages = built.body.messages;
  assert.equal(messages.length, 3);
  assert.equal(messages[2].role, 'user');
  assert.deepEqual(messages[2].content.map(part => part.tool_use_id), ['tool-a', 'tool-b']);
});
