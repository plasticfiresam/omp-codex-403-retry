import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Codex 403 recovery in the installed OMP runtime', t => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-codex-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Exercise normal package discovery, without any plugins from the user's HOME.
  const name = 'omp-codex-403-retry';
  const plugins = join(dir, '.omp', 'plugins');
  const installed = join(plugins, 'node_modules', name);
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(plugins, 'package.json'), JSON.stringify({ dependencies: { [name]: '*' } }));
  for (const file of ['package.json', 'index.ts']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(installed, file));
  }
  // npm prepends the SDK's Bun-only development CLI. Exercise the installed OMP binary instead.
  const sdkBin = join(import.meta.dirname, '..', 'node_modules', '.bin');
  const path = process.env.PATH.split(delimiter).filter(entry => entry !== sdkBin).join(delimiter);
  const run = spawnSync('omp', [
    '--mode', 'rpc', '--offline', '--no-session', '--no-skills', '--no-lsp', '--no-rules',
    '--model', 'openai-codex/gpt-6.3-astra',
    '--no-title', '--extension', fileURLToPath(new URL('./scenarios.ts', import.meta.url)),
  ], {
    cwd: dir, env: { HOME: dir, PATH: path, PI_CODING_AGENT_DIR: join(dir, '.omp', 'agent') },
    input: '{"type":"prompt","message":"/retry-status"}\n',
    encoding: 'utf8', timeout: 15_000,
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^codex scenarios passed$/m, run.stderr);
  const ui = run.stdout.split('\n').filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line)).filter(frame => frame.type === 'extension_ui_request');
  const statuses = ui.filter(frame => frame.method === 'setStatus' && frame.statusKey === 'codex-403-retry')
    .map(frame => frame.statusText);
  assert.match(statuses[0], /повтор 1\/5 через 1 с/);
  assert.ok(statuses.some(text => text?.includes('повтор 5/5 через 16 с')));
  assert.equal(statuses.at(-1), undefined);
  const notices = ui.filter(frame => frame.method === 'notify');
  assert.ok(notices.some(frame => frame.message.includes('соединение восстановлено · повтор 2/5')));
  assert.ok(notices.some(frame => frame.notifyType === 'warning' && frame.message.includes('исчерпаны все 5')));
  const report = notices.find(frame => frame.message.includes('обработчик'))?.message;
  assert.match(report, /плагин загружен · обработчик получал запросы/);
  assert.match(report, /Запросов: 5 · ответов 403: 10 · повторов: 8/);
  assert.match(report, /Восстановлено: 1 · лимит исчерпан: 1/);
  assert.match(report, /повтор отменён/);
});
