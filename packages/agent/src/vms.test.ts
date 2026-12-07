import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTart, parseTartList, superviseVms, vmSupervisor, type TartRunner, type VmOptions } from './vms.ts';

const GB = 1024 ** 3;

type FakeVm = { name: string; isRunning: boolean; exit?: () => void };

function fakeTart(initial: { name: string; isRunning: boolean }[] = []): { tart: TartRunner; vms: Map<string, FakeVm>; calls: string[] } {
  const vms = new Map<string, FakeVm>(initial.map((vm) => [vm.name, { ...vm }]));
  const calls: string[] = [];
  const tart: TartRunner = {
    list: async () => [...vms.values()].map((vm) => ({ name: vm.name, isLocal: true, isRunning: vm.isRunning })),
    clone: async (image, name) => {
      calls.push(`clone ${image} ${name}`);
      vms.set(name, { name, isRunning: false });
    },
    set: async (name, opts) => {
      calls.push(`set ${name} ${opts.memoryMb}${opts.cpus !== undefined ? ` ${opts.cpus}` : ''}`);
    },
    run: (name) => {
      calls.push(`run ${name}`);
      let exit = (): void => {};
      const exited = new Promise<void>((resolve) => {
        exit = resolve;
      });
      const vm = vms.get(name);
      if (vm) {
        vm.exit = () => {
          vm.isRunning = false;
          exit();
        };
      }
      return { exited, kill: () => vm?.exit?.() };
    },
    stop: async (name) => {
      calls.push(`stop ${name}`);
      vms.get(name)?.exit?.();
      const vm = vms.get(name);
      if (vm) {
        vm.isRunning = false;
      }
    },
    delete: async (name) => {
      calls.push(`delete ${name}`);
      vms.delete(name);
    },
  };
  return { tart, vms, calls };
}

function options(tart: TartRunner, extra: Partial<VmOptions> = {}): VmOptions & { lines: string[] } {
  const lines: string[] = [];
  return { image: 'devicepool-bison', tart, log: (line) => lines.push(line), signal: new AbortController().signal, freeBytes: () => 64 * GB, lines, ...extra };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('stopped workspace VMs are deleted and other VMs are left alone', async () => {
  const fake = fakeTart([
    { name: 'dp-ws-old', isRunning: false },
    { name: 'devicepool-bison', isRunning: false },
    { name: 'ci-runner', isRunning: false },
  ]);
  await vmSupervisor(options(fake.tart, { warm: 0 })).tick();
  assert.deepEqual([...fake.vms.keys()].sort(), ['ci-runner', 'devicepool-bison']);
});

test('it clones, sizes and starts VMs until warm is reached', async () => {
  const fake = fakeTart();
  const supervisor = vmSupervisor(options(fake.tart, { warm: 2, max: 2, memoryGb: 6, cpus: 4 }));
  await supervisor.tick();
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(supervisor.owned().length, 2);
  assert.equal(fake.calls.filter((c) => c.startsWith('clone devicepool-bison dp-ws-')).length, 2);
  assert.ok(fake.calls.some((c) => /^set dp-ws-\w+ 6144 4$/.test(c)));
  assert.equal(fake.calls.filter((c) => c.startsWith('run ')).length, 2);
});

test('a VM whose tart run is alive counts as running before tart list says so', async () => {
  const fake = fakeTart();
  const supervisor = vmSupervisor(options(fake.tart));
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(fake.calls.filter((c) => c.startsWith('clone')).length, 1);
  assert.equal(fake.calls.filter((c) => c.startsWith('delete')).length, 0);
});

test('max caps the VMs even when warm asks for more', async () => {
  const fake = fakeTart();
  const supervisor = vmSupervisor(options(fake.tart, { warm: 3, max: 1 }));
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(supervisor.owned().length, 1);
});

test('a VM whose run process exits is wiped and replaced', async () => {
  const fake = fakeTart();
  const supervisor = vmSupervisor(options(fake.tart));
  await supervisor.tick();
  const [first] = supervisor.owned();
  assert.ok(first);
  fake.vms.get(first)?.exit?.();
  await settle();
  await supervisor.tick();
  assert.ok(fake.calls.includes(`delete ${first}`));
  assert.equal(fake.vms.has(first), false);
  assert.equal(supervisor.owned().length, 1);
  assert.notEqual(supervisor.owned()[0], first);
});

test('it never starts a third macOS VM, counting VMs it did not start', async () => {
  const fake = fakeTart([{ name: 'ci-runner', isRunning: true }]);
  const opts = options(fake.tart, { warm: 2, max: 2 });
  const supervisor = vmSupervisor(opts);
  await supervisor.tick();
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(supervisor.owned().length, 1);
  assert.equal(opts.lines.filter((l) => /macOS allows 2/.test(l)).length, 1);
  assert.ok(opts.lines.some((l) => l.includes('ci-runner')));
});

test('two foreign running VMs leave no room at all', async () => {
  const fake = fakeTart([{ name: 'ci-a', isRunning: true }, { name: 'ci-b', isRunning: true }]);
  const supervisor = vmSupervisor(options(fake.tart));
  await supervisor.tick();
  assert.equal(supervisor.owned().length, 0);
});

test('it refuses to start a VM without enough free memory and says why', async () => {
  const fake = fakeTart();
  let free = 9 * GB;
  const opts = options(fake.tart, { memoryGb: 8, freeBytes: () => free });
  const supervisor = vmSupervisor(opts);
  await supervisor.tick();
  assert.equal(supervisor.owned().length, 0);
  assert.ok(opts.lines.some((l) => /9\.0 GB of memory is free, and a VM needs 8 GB plus 2 GB headroom/.test(l)));
  free = 10 * GB;
  await supervisor.tick();
  assert.equal(supervisor.owned().length, 1);
});

test('on abort it stops and deletes only the VMs it started', async () => {
  const fake = fakeTart([{ name: 'ci-runner', isRunning: true }]);
  const controller = new AbortController();
  const opts = options(fake.tart, { warm: 2, max: 2, signal: controller.signal, intervalMs: 1 });
  const done = superviseVms(opts);
  while (!fake.calls.some((c) => c.startsWith('run '))) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const started = fake.calls.find((c) => c.startsWith('run '))?.slice(4);
  controller.abort();
  await done;
  assert.ok(started);
  assert.ok(fake.calls.includes(`stop ${started}`));
  assert.ok(fake.calls.includes(`delete ${started}`));
  assert.deepEqual([...fake.vms.keys()], ['ci-runner']);
  assert.equal(fake.calls.includes('stop ci-runner'), false);
});

test('a running workspace VM left by an earlier supervisor counts and is not deleted', async () => {
  const fake = fakeTart([{ name: 'dp-ws-left', isRunning: true }]);
  const supervisor = vmSupervisor(options(fake.tart));
  await supervisor.tick();
  assert.equal(supervisor.owned().length, 0);
  assert.ok(fake.vms.has('dp-ws-left'));
  await supervisor.shutdown();
  assert.ok(fake.vms.has('dp-ws-left'));
});

test('tart list output is read from its JSON, skipping OCI cache entries for deletion', () => {
  const vms = parseTartList(JSON.stringify([
    { Name: 'dp-ws-a1', Source: 'local', State: 'running', Running: true, Disk: 50 },
    { Name: 'ghcr.io/cirruslabs/macos:latest', Source: 'OCI', State: 'stopped', Running: false },
    { Name: 'dp-ws-b2', Source: 'local', State: 'stopped' },
  ]));
  assert.deepEqual(vms, [
    { name: 'dp-ws-a1', isLocal: true, isRunning: true },
    { name: 'ghcr.io/cirruslabs/macos:latest', isLocal: false, isRunning: false },
    { name: 'dp-ws-b2', isLocal: true, isRunning: false },
  ]);
});

test('tart is found outside PATH in ~/.local/bin', () => {
  const home = mkdtempSync(join(tmpdir(), 'devicepool-tart-'));
  try {
    const bin = join(home, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'tart'), '#!/bin/sh\n', { mode: 0o755 });
    const found = findTart('/nonexistent', home);
    assert.ok(found === join(bin, 'tart') || found === '/opt/homebrew/bin/tart' || found === '/usr/local/bin/tart');
    assert.equal(findTart(bin, '/nonexistent'), join(bin, 'tart'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
