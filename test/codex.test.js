import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Codex 403 recovery in the installed OMP runtime', t => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-codex-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // npm prepends the SDK's Bun-only development CLI. Exercise the installed OMP binary instead.
  const sdkBin = join(import.meta.dirname, '..', 'node_modules', '.bin');
  const path = process.env.PATH.split(delimiter).filter(entry => entry !== sdkBin).join(delimiter);
  const run = spawnSync('omp', [
    '--mode', 'rpc', '--offline', '--no-session', '--no-skills', '--no-lsp', '--no-rules',
    '--model', 'openai-codex/gpt-6.3-astra',
    '--trusted-extension', fileURLToPath(new URL('../index.ts', import.meta.url)),
    '--trusted-extension', fileURLToPath(new URL('./scenarios.ts', import.meta.url)),
  ], {
    cwd: dir, env: { ...process.env, PATH: path, PI_CODING_AGENT_DIR: dir },
    encoding: 'utf8', timeout: 15_000,
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^codex scenarios passed$/m, run.stderr);
});
