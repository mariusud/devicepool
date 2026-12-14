import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const nightly = new URL('../../../vm/nightly.sh', import.meta.url).pathname;

type Run = { status: number | null; calls: string[]; isVmLeft: boolean; buildPid: number };

/** Runs vm/nightly.sh with fake launchctl and tart, next to a build.sh made from `build`. */
async function runNightly(build: string, opts: { env?: Record<string, string>; termAfterMs?: number } = {}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-'));
  const bin = join(dir, 'bin');
  const log = join(dir, 'calls.log');
  const vm = join(dir, 'vm');
  const write = (path: string, body: string): void => {
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  copyFileSync(nightly, join(dir, 'nightly.sh'));
  await import('node:fs/promises').then((fs) => fs.mkdir(bin));
  write(join(bin, 'launchctl'), `echo "launchctl $1" >> ${log}`);
  write(join(bin, 'tart'), `echo "tart $1" >> ${log}\ncase $1 in get) [[ -f ${vm} ]] ;; delete) rm -f ${vm} ;; esac`);
  // Packer creates the VM first, then the build goes on.
  write(join(dir, 'build.sh'), `echo $$ > ${dir}/build.pid\ntouch ${vm}\n${build}`);
  const child = spawn('bash', [join(dir, 'nightly.sh')], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, ...opts.env },
  });
  if (opts.termAfterMs !== undefined) {
    setTimeout(() => child.kill('SIGTERM'), opts.termAfterMs);
  }
  const status = await new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const buildPid = Number(readFileSync(join(dir, 'build.pid'), 'utf8'));
  return { status, calls: readFileSync(log, 'utf8').trim().split('\n'), isVmLeft: existsSync(vm), buildPid };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a failed build deletes its unfinished VM and starts the VM supervisor again', async () => {
  const run = await runNightly('exit 3');
  assert.equal(run.status, 3);
  assert.equal(run.isVmLeft, false);
  assert.equal(run.calls[0], 'launchctl bootout');
  assert.equal(run.calls.at(-1), 'launchctl bootstrap');
});

test('a build over the time limit is stopped, with everything it started', async () => {
  const run = await runNightly('sleep 600', { env: { BUILD_TIMEOUT_MINUTES: '0' } });
  assert.equal(run.status, 124);
  assert.equal(isRunning(run.buildPid), false);
  assert.equal(run.isVmLeft, false);
  assert.equal(run.calls.at(-1), 'launchctl bootstrap');
});

test('booting the nightly job out stops a hung build and still starts the supervisor again', async () => {
  const run = await runNightly('sleep 600', { termAfterMs: 1500 });
  assert.equal(run.status, 143);
  assert.equal(isRunning(run.buildPid), false);
  assert.equal(run.isVmLeft, false);
  assert.equal(run.calls.at(-1), 'launchctl bootstrap');
});
