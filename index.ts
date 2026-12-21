import {
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  type Model,
  type StreamFunction,
} from '@oh-my-pi/pi-ai';
import { streamOpenAICodexResponses } from '@oh-my-pi/pi-ai/providers/register-builtins';
import { notifyProviderRetry, waitForRetry } from '@oh-my-pi/pi-ai/utils/retry-wait';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

const delays = [1000, 2000, 4000, 8000, 16000];

const streamCodex: StreamFunction<'openai-codex-responses'> = (model, context, options) => {
  const output = createAssistantMessageEventStream();
  const { signal, providerRetryWait } = options;

  async function run() {
    attempts: for (let attempt = 0; ; attempt++) {
      // Call the built-in adapter directly: stream() would dispatch back into this hook.
      const source = streamOpenAICodexResponses(model, context, options);
      let start: Extract<AssistantMessageEvent, { type: 'start' }> | undefined;
      let committed = false;
      for await (const event of source) {
        // A synthetic start is safe to discard. Never replay any content or tool events.
        if (!committed && event.type === 'start') {
          start = event;
          continue;
        }
        if (!committed && event.type === 'error' && event.reason === 'error' &&
            event.error.errorStatus === 403 && event.error.content.length === 0 &&
            attempt < delays.length && !signal?.aborted) {
          const delayMs = delays[attempt];
          notifyProviderRetry(options, model, {
            attempt: attempt + 1, maxAttempts: delays.length + 1, status: 403, reason: 'Forbidden', delayMs,
          });
          try {
            await waitForRetry(providerRetryWait, delayMs, signal);
            signal?.throwIfAborted();
          } catch (error) {
            if (!signal?.aborted) throw error;
            const { role, api, provider, model, usage, timestamp } = event.error;
            output.push({ type: 'error', reason: 'aborted', error: {
              role, api, provider, model, usage, timestamp, content: [],
              stopReason: 'aborted', errorMessage: 'Request was aborted',
            } });
            return;
          }
          continue attempts;
        }
        if (start) {
          output.push(start);
          start = undefined;
        }
        committed = true;
        output.push(event);
      }
      output.end();
      return;
    }
  }

  void run().catch(error => output.fail(error));
  return output;
};

export default function codexRetry(pi: ExtensionAPI) {
  pi.registerProvider('openai-codex', {
    stream(model, context, options) {
      return streamCodex(model as Model<'openai-codex-responses'>, context, options);
    },
  });
}
