import assert from 'node:assert/strict';
import { stream } from '@oh-my-pi/pi-ai';
import { getBundledModels } from '@oh-my-pi/pi-catalog/models';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

// Run through OMP's provider registry and Codex SSE parser; only network and time are synthetic.
async function request(sessionId: string, statuses: number[], cancel = false) {
  const model = { ...getBundledModels('openai-codex')[0], baseUrl: 'https://test.invalid', preferWebsockets: false };
  const controller = new AbortController();
  const delays: number[] = [];
  const reported: number[] = [];
  let calls = 0;
  const events = stream(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, {
    apiKey: 'local-test', sessionId, signal: controller.signal, preferWebsockets: false,
    async fetch() {
      const status = statuses[calls++] ?? 400;
      if (status !== 200) return new Response(status === 403 ? '<html>Unable to load</html>' : 'Not 403', { status });
      const item = { type: 'message', id: 'msg_1', role: 'assistant', content: [] };
      const part = { type: 'output_text', text: 'ok', annotations: [] };
      const message = { ...item, content: [part] };
      const response = { id: 'resp_test', status: 'completed', output: [message] };
      const frames = [
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { ...part, text: '' } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
        { type: 'response.output_item.done', output_index: 0, item: message },
        { type: 'response.completed', response },
      ];
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    onProviderRetry(retry) { reported.push(retry.delayMs); },
    async providerRetryWait(ms, signal) {
      delays.push(ms);
      if (cancel) controller.abort();
      signal?.throwIfAborted();
    },
  });
  const types = [];
  for await (const event of events) types.push(event.type === 'text_delta' ? event.delta : event.type);
  const result = await events.result();
  assert.deepEqual(reported, delays);
  return { calls, delays, types, stop: result.stopReason, status: result.errorStatus };
}

export default function scenarios(pi: ExtensionAPI) {
  pi.on('session_start', async (_, ctx) => {
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      assert.deepEqual(await request(sessionId, [403, 403, 200]), {
        calls: 3, delays: [1000, 2000], types: ['start', 'text_start', 'ok', 'text_end', 'done'],
        stop: 'stop', status: undefined,
      });
      assert.deepEqual(await request(sessionId, [403, 403, 403, 403, 403, 403, 200]), {
        calls: 6, delays: [1000, 2000, 4000, 8000, 16000], types: ['error'], stop: 'error', status: 403,
      });
      assert.deepEqual(await request(sessionId, [401, 200]), {
        calls: 1, delays: [], types: ['error'], stop: 'error', status: 401,
      });
      assert.deepEqual(await request(sessionId, [403, 400, 200]), {
        calls: 2, delays: [1000], types: ['error'], stop: 'error', status: 400,
      });
      assert.deepEqual(await request(sessionId, [403, 200], true), {
        calls: 1, delays: [1000], types: ['error'], stop: 'aborted', status: undefined,
      });
      console.log('codex scenarios passed');
    } catch (error) {
      console.error(error);
    }
  });
}
