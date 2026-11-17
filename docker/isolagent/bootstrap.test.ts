import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const cli = resolve('cli/orc.ts');
const bootstrap = resolve('docker/isolagent/bootstrap.sh');
let root: string;
let repo: string;
let env: NodeJS.ProcessEnv;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function orc(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: repo, env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function runBootstrap(extra: NodeJS.ProcessEnv = {}) {
  return spawnSync('sh', [bootstrap], { env: { ...env, ...extra }, encoding: 'utf8' });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orc-isolagent-'));
  repo = join(root, 'mounted repo');
  const bin = join(root, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  mkdirSync(join(root, 'home'));
  env = { ...process.env, HOME: join(root, 'home'), ORC_DATA_HOME: join(root, 'state'), ORC_PROJECT_DIR: repo,
    PATH: `${bin}:${process.env.PATH}`, ORC_PROVIDER: 'claude' };
  delete env.ORC_PROJECT_ID;
  delete env.ORC_STATE_DIR;
  expect(spawnSync('git', ['init', repo], { env }).status).toBe(0);
  writeFileSync(join(bin, 'orc'), `#!/bin/sh\nif [ "\${FAIL_INIT:-}" = 1 ] && [ "$1" = init ]; then echo 'init failed' >&2; exit 1; fi\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, { mode: 0o755 });
  // Setup checks availability; it starts neither tmux nor a provider session.
  for (const binary of ['tmux', 'claude', 'codex']) {
    writeFileSync(join(bin, binary), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it('registers and configures the mount, installs assets, and preserves settings on restart', () => {
  const first = runBootstrap({ ORC_PROJECT_ID: 'wrong-project', ORC_STATE_DIR: '/unused' });
  expect(first.status, first.stderr).toBe(0);
  const projects = JSON.parse(orc('project', 'list')) as Array<{ id: string }>;
  expect(projects).toHaveLength(1);
  expect(JSON.parse(orc('project', 'config', 'list'))).toMatchObject({ default_provider: 'claude', 'worker_pool.max_workers': 1 });
  const skill = join(env.HOME!, '.claude', 'skills', 'orc-commands', 'SKILL.md');
  expect(readFileSync(skill, 'utf8')).toContain('orc');
  expect(existsSync(join(repo, '.claude'))).toBe(false);

  orc('project', 'config', 'set', 'default_provider', 'codex');
  orc('project', 'config', 'set', 'worker_pool.provider', 'claude');
  orc('project', 'config', 'set', 'worker_pool.max_workers', '0');
  const second = runBootstrap();
  expect(second.status, second.stderr).toBe(0);
  expect(JSON.parse(orc('project', 'list'))).toMatchObject([{ id: projects[0].id }]);
  expect(JSON.parse(orc('project', 'config', 'list'))).toMatchObject({
    default_provider: 'codex', 'worker_pool.provider': 'claude', 'worker_pool.max_workers': 0,
  });
  expect(existsSync(join(env.HOME!, '.codex', 'skills', 'orc-commands', 'SKILL.md'))).toBe(true);
}, 30_000);

it('reports a failed init and completes it on the next start', () => {
  const first = runBootstrap({ FAIL_INIT: '1' });
  expect(first.status).toBe(1);
  expect(first.stderr).toContain('init failed');
  expect(first.stdout).not.toContain('setup complete');
  expect(JSON.parse(orc('project', 'list'))).toHaveLength(1);
  expect(JSON.parse(orc('project', 'config', 'list'))).not.toHaveProperty('default_provider');
  const second = runBootstrap({ ORC_PROVIDER: 'codex' });
  expect(second.status, second.stderr).toBe(0);
  expect(JSON.parse(orc('project', 'config', 'list'))).toMatchObject({ default_provider: 'codex' });
}, 30_000);
