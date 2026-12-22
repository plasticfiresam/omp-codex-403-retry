import {
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  type Model,
  type StreamFunction,
} from '@oh-my-pi/pi-ai';
import { streamOpenAICodexResponses } from '@oh-my-pi/pi-ai/providers/register-builtins';
import { notifyProviderRetry, waitForRetry } from '@oh-my-pi/pi-ai/utils/retry-wait';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';

const delays = [1000, 2000, 4000, 8000, 16000];
const statusKey = 'codex-403-retry';

// OMP shares the provider hook between sessions. Route UI and counters to the
// originating session, not the last extension instance that registered it.
const sessions = new Map<string, RetryMonitor>();

class RetryMonitor {
  requests = 0;
  forbidden = 0;
  retries = 0;
  recovered = 0;
  exhausted = 0;
  last = 'ошибок 403 не было';
  private active = new Map<number, { attempt: number; until: number }>();
  private stopTimer?: () => void;
  private disposed = false;

  constructor(private ctx: ExtensionContext) {}

  private status() {
    const current = this.active.values().next().value;
    if (!current) return;
    const seconds = Math.max(1, Math.ceil((current.until - Date.now()) / 1000));
    const count = this.active.size > 1 ? ` · запросов: ${this.active.size}` : '';
    return `Codex 403 · повтор ${current.attempt}/${delays.length}` +
      (current.until ? ` через ${seconds} с` : ' · ждём ответ') + count;
  }

  private render() {
    this.ctx.ui.setStatus(statusKey, this.status());
  }

  wait(id: number, attempt: number, delayMs: number) {
    if (this.disposed) return;
    this.active.set(id, { attempt, until: Date.now() + delayMs });
    this.render();
    if (!this.stopTimer) {
      const timer = this.ctx.setInterval(() => this.render(), 1000);
      this.stopTimer = () => this.ctx.clearTimer(timer);
    }
  }

  sent(id: number) {
    if (this.disposed) return;
    this.retries++;
    this.active.get(id)!.until = 0;
    this.render();
  }

  clear(id: number) {
    if (!this.active.delete(id)) return;
    if (!this.active.size) {
      this.stopTimer?.();
      this.stopTimer = undefined;
    }
    this.render();
  }

  finish(id: number, result: string, level?: 'info' | 'warning') {
    if (this.disposed) return;
    this.clear(id);
    this.last = `${new Date().toLocaleTimeString()} · ${result}`;
    if (level) this.ctx.ui.notify(`Codex 403 · ${result}`, level);
  }

  report() {
    return [
      `Codex 403 · плагин загружен · обработчик ${this.requests ? 'получал запросы' : 'ещё не вызывался'}`,
      `Запросов: ${this.requests} · ответов 403: ${this.forbidden} · повторов: ${this.retries}`,
      `Восстановлено: ${this.recovered} · лимит исчерпан: ${this.exhausted}`,
      this.status() ?? `Последний результат: ${this.last}`,
    ].join('\n');
  }

  dispose() {
    this.disposed = true;
    this.stopTimer?.();
    if (this.active.size) this.ctx.ui.setStatus(statusKey, undefined);
    this.active.clear();
  }
}

const streamCodex: StreamFunction<'openai-codex-responses'> = (model, context, options) => {
  const output = createAssistantMessageEventStream();
  const { signal, providerRetryWait } = options;
  const monitor = options.sessionId ? sessions.get(options.sessionId) : undefined;
  const id = monitor ? ++monitor.requests : 0;

  async function run() {
    attempts: for (let attempt = 0; ; attempt++) {
      if (attempt) monitor?.sent(id);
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
        if (event.type === 'error' && event.error.errorStatus === 403) {
          if (monitor) monitor.forbidden++;
          if (event.reason === 'aborted' || signal?.aborted) {
            monitor?.finish(id, 'запрос отменён');
          } else if (committed || event.error.content.length) {
            monitor?.finish(id, 'без повтора: ответ уже начался', 'warning');
          } else if (attempt === delays.length) {
            if (monitor) monitor.exhausted++;
            monitor?.finish(id, `исчерпаны все ${attempt} повторов · проверьте /login`, 'warning');
          } else {
            const delayMs = delays[attempt];
            monitor?.wait(id, attempt + 1, delayMs);
            notifyProviderRetry(options, model, {
              attempt: attempt + 1, maxAttempts: delays.length + 1, status: 403, reason: 'Forbidden', delayMs,
            });
            try {
              await waitForRetry(providerRetryWait, delayMs, signal);
              signal?.throwIfAborted();
            } catch (error) {
              if (!signal?.aborted) throw error;
              monitor?.finish(id, 'повтор отменён');
              const { role, api, provider, model, usage, timestamp } = event.error;
              output.push({ type: 'error', reason: 'aborted', error: {
                role, api, provider, model, usage, timestamp, content: [],
                stopReason: 'aborted', errorMessage: 'Request was aborted',
              } });
              return;
            }
            continue attempts;
          }
        } else if (attempt && monitor) {
          if (event.type === 'done') {
            monitor.recovered++;
            monitor.finish(id, `соединение восстановлено · повтор ${attempt}/${delays.length}`, 'info');
          } else if (event.type === 'error') {
            const status = event.error.errorStatus;
            monitor.finish(id, event.reason === 'aborted' ? 'повтор отменён' :
              `повтор завершился ошибкой${status ? ` HTTP ${status}` : ''}`);
          } else if (!committed) {
            monitor.clear(id);
          }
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

  void run().catch(error => {
    monitor?.clear(id);
    output.fail(error);
  });
  return output;
};

export default function codexRetry(pi: ExtensionAPI) {
  pi.registerProvider('openai-codex', {
    stream(model, context, options) {
      return streamCodex(model as Model<'openai-codex-responses'>, context, options);
    },
  });

  let sessionId: string;
  function detach() {
    sessions.get(sessionId)?.dispose();
    sessions.delete(sessionId);
  }
  function attach(_: unknown, ctx: ExtensionContext) {
    detach();
    sessionId = ctx.sessionManager.getSessionId();
    sessions.set(sessionId, new RetryMonitor(ctx));
  }
  pi.on('session_start', attach);
  pi.on('session_switch', attach);
  pi.on('session_clear', attach);
  pi.on('session_shutdown', detach);
  pi.registerCommand('retry-status', {
    description: 'Состояние и статистика повторов Codex при HTTP 403',
    async handler(_, ctx) {
      const monitor = sessions.get(ctx.sessionManager.getSessionId());
      ctx.ui.notify(monitor?.report() ?? 'Codex 403 · сессия не подключена', monitor ? 'info' : 'warning');
    },
  });
}
