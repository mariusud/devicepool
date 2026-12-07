import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXEC_OUTPUT_BYTES } from '@devicepool/protocol';
import { needsRebuild, pickSimulator, tail, Workspace, type Command, type Runner, type WorkspaceOptions } from './workspace.ts';

const opts: WorkspaceOptions = {
  name: 'bison',
  repo: '/Users/admin/silo',
  bundleId: 'no.monil.bison.dev',
  scheme: 'Bison',
  xcodeWorkspace: 'bison/ios/Bison.xcworkspace',
  nativePaths: ['bison/app.config.ts', 'bison/package.json', 'bison/pnpm-lock.yaml', 'bison/patches/', 'bison/modules/'],
};

function fakeGit(changed: string[]): { calls: Command[]; run: Runner } {
  const calls: Command[] = [];
  let head = 'old-sha';
  const run: Runner = async (c) => {
    calls.push(c);
    const line = [c.file, ...c.args].join(' ');
    if (line === 'git rev-parse HEAD') {
      return { exitCode: 0, output: `${head}\n` };
    }
    if (line === 'git checkout --force FETCH_HEAD') {
      head = 'new-sha';
    }
    if (line.startsWith('git diff --name-only')) {
      return { exitCode: 0, output: changed.join('\n') };
    }
    return { exitCode: 0, output: '' };
  };
  return { calls, run };
}

function steps(calls: Command[]): string[] {
  return calls.map((c) => [c.file, ...c.args].join(' '));
}

test('a native change reinstalls pods, rebuilds and reinstalls the app before relaunching it', async () => {
  const { calls, run } = fakeGit(['bison/src/App.tsx', 'bison/patches/react-native+0.81.patch']);
  const ws = new Workspace(opts, { run, listDir: async () => ['Bison.app', 'Bison.swiftmodule'], home: '/Users/admin' });
  const out = await ws.checkout('SIM-1', { pr: 42 });
  assert.equal(out.rebuilt, true);
  assert.equal(out.sha, 'new-sha');
  assert.equal(out.ref, 'pull/42/merge');
  assert.deepEqual(steps(calls), [
    'git rev-parse HEAD',
    'git fetch --no-tags origin pull/42/merge',
    'git checkout --force FETCH_HEAD',
    'git rev-parse HEAD',
    'git diff --name-only old-sha new-sha',
    'pnpm install --frozen-lockfile',
    'npx expo prebuild --platform ios --no-install',
    'pod install',
    'xcodebuild -workspace /Users/admin/silo/bison/ios/Bison.xcworkspace -scheme Bison -configuration Debug -sdk iphonesimulator -derivedDataPath /Users/admin/DerivedData build',
    'xcrun simctl install SIM-1 /Users/admin/DerivedData/Build/Products/Debug-iphonesimulator/Bison.app',
    'xcrun simctl terminate SIM-1 no.monil.bison.dev',
    'xcrun simctl launch SIM-1 no.monil.bison.dev',
  ]);
  assert.equal(calls.find((c) => c.file === 'pnpm')?.cwd, '/Users/admin/silo/bison');
  assert.equal(calls.find((c) => c.file === 'npx')?.cwd, '/Users/admin/silo/bison');
  assert.equal(calls.find((c) => c.file === 'pod')?.cwd, '/Users/admin/silo/bison/ios');
  assert.ok(calls.every((c) => c.timeoutMs > 0 && c.timeoutMs <= 20 * 60_000));
});

test('a JS-only change just relaunches the app so it reloads from Metro', async () => {
  const { calls, run } = fakeGit(['bison/src/App.tsx', 'bison/src/i18next/translations/english.json']);
  const devClientUrl = 'monil://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081';
  const ws = new Workspace({ ...opts, devClientUrl }, { run, listDir: async () => [], sleep: async () => {} });
  const out = await ws.checkout('SIM-1', { ref: 'main' });
  assert.equal(out.rebuilt, false);
  assert.equal(out.ref, 'main');
  assert.deepEqual(steps(calls).slice(1), [
    'git fetch --no-tags origin main',
    'git checkout --force FETCH_HEAD',
    'git rev-parse HEAD',
    'git diff --name-only old-sha new-sha',
    'xcrun simctl terminate SIM-1 no.monil.bison.dev',
    'xcrun simctl launch SIM-1 no.monil.bison.dev',
    `xcrun simctl openurl SIM-1 ${devClientUrl}`,
  ]);
});

test('a failed fetch names the step and stops before touching the app', async () => {
  const calls: Command[] = [];
  const ws = new Workspace(opts, {
    run: async (c) => {
      calls.push(c);
      return c.args[0] === 'fetch' ? { exitCode: 128, output: "fatal: couldn't find remote ref pull/9999/head" } : { exitCode: 0, output: 'sha\n' };
    },
  });
  await assert.rejects(ws.checkout('SIM-1', { pr: 9999 }), (err: Error & { code?: string }) => err.code === 'GIT_FETCH_FAILED' && /pull\/9999\/head/.test(err.message));
  // The merge ref is tried first, then the head.
  assert.deepEqual(steps(calls).slice(1), ['git fetch --no-tags origin pull/9999/merge', 'git fetch --no-tags origin pull/9999/head']);
  await assert.rejects(ws.checkout('SIM-1', { ref: '--upload-pack=evil' }), (err: Error & { code?: string }) => err.code === 'BAD_CHECKOUT');
});

test('exec runs zsh -lc in the repo and keeps the last 64 KB of output', async () => {
  const calls: Command[] = [];
  const big = `${'a'.repeat(100_000)}${'z'.repeat(EXEC_OUTPUT_BYTES)}`;
  const ws = new Workspace(opts, {
    run: async (c) => {
      calls.push(c);
      return { exitCode: 3, output: big };
    },
  });
  const out = await ws.exec('pnpm test');
  assert.equal(out.exitCode, 3);
  assert.equal(Buffer.byteLength(out.output), EXEC_OUTPUT_BYTES);
  assert.ok(!out.output.includes('a'));
  assert.deepEqual(calls[0], { file: 'zsh', args: ['-lc', 'pnpm test'], cwd: '/Users/admin/silo', timeoutMs: 300_000 });
  await ws.exec('sleep 9999', 5000);
  assert.equal(calls[1]?.timeoutMs, 1800_000);
});

test('a command stopped at its timeout answers 124 and says so', async () => {
  const ws = new Workspace(opts, { run: async () => ({ exitCode: null, output: 'partial' }) });
  const out = await ws.exec('sleep 10', 1);
  assert.equal(out.exitCode, 124);
  assert.match(out.output, /^partial\n.*stopped after 1 s/);
});

test('helpers: native paths are prefixes, tail never splits a character, and the booted simulator wins', () => {
  assert.equal(needsRebuild(['bison/pnpm-lock.yaml'], opts.nativePaths), true);
  assert.equal(needsRebuild(['bison/package.json'], opts.nativePaths), true);
  assert.equal(needsRebuild(['bison/modules/haptics/ios/Haptics.swift'], opts.nativePaths), true);
  assert.equal(needsRebuild(['bison/src/App.tsx', 'pnpm-lock.yaml', 'bison/patchesfoo.ts'], opts.nativePaths), false);
  assert.equal(needsRebuild([], opts.nativePaths), false);
  assert.equal(tail('æøå', 4), 'øå');
  assert.equal(tail('short'), 'short');
  const list = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.watchOS-11-0': [{ udid: 'W', name: 'Watch', state: 'Booted', isAvailable: true }],
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
        { udid: 'A', name: 'iPhone 17', state: 'Shutdown', isAvailable: true },
        { udid: 'B', name: 'iPhone 17 Pro', state: 'Booted', isAvailable: true },
      ],
    },
  });
  assert.deepEqual(pickSimulator(list), { udid: 'B', name: 'iPhone 17 Pro', os: '26.5', isBooted: true });
  assert.equal(pickSimulator('{"devices":{}}'), null);
});
