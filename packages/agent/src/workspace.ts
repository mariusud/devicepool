import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  CHECKOUT_TIMEOUT_MS,
  EXEC_DEFAULT_S,
  EXEC_MAX_S,
  EXEC_OUTPUT_BYTES,
  isGitRef,
  type CheckoutResult,
  type CheckoutTarget,
  type ExecResult,
} from '@devicepool/protocol';
import { ToolError } from './drivers/tool-error.ts';

export type WorkspaceOptions = {
  name: string;
  repo: string;
  bundleId: string;
  scheme: string;
  xcodeWorkspace: string;
  nativePaths: string[];
  /** Opened after a checkout instead of a plain launch, so an Expo dev client loads the bundle rather than its launcher. */
  devClientUrl?: string;
};

export type Command = { file: string; args: string[]; cwd: string; timeoutMs: number; maxBytes?: number };

/** Runs a command to the end. exitCode is null when it was killed at its timeout; output is stdout and stderr together, capped at the end. */
export type Runner = (c: Command) => Promise<{ exitCode: number | null; output: string }>;

export type WorkspaceDeps = {
  run: Runner;
  listDir: (dir: string) => Promise<string[]>;
  now: () => number;
  home: string;
  /** Answers iOS's "Open in <app>?" prompt that a custom-scheme openurl raises. */
  confirmOpen: (udid: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
};

export type WorkspaceSimulator = { udid: string; name: string; os: string; isBooted: boolean };

const GIT_TIMEOUT_MS = 5 * 60_000;
const SIMCTL_TIMEOUT_MS = 2 * 60_000;
const LAUNCH_SETTLE_MS = 3_000;
/** For output the agent parses, which a cut would corrupt. */
const FULL_OUTPUT_BYTES = 64 * 1024 * 1024;

export function tail(text: string, maxBytes: number = EXEC_OUTPUT_BYTES): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) {
    return text;
  }
  // Drop a split UTF-8 sequence at the cut.
  return bytes.subarray(bytes.length - maxBytes).toString('utf8').replace(/^\uFFFD+/, '');
}

export function needsRebuild(changed: string[], nativePaths: string[]): boolean {
  return changed.some((path) => nativePaths.some((prefix) => path.startsWith(prefix)));
}

export const runCommand: Runner = (c) =>
  new Promise((resolve, reject) => {
    const child = spawn(c.file, c.args, { cwd: c.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const maxBytes = c.maxBytes ?? EXEC_OUTPUT_BYTES;
    let size = 0;
    const keep = (chunk: Buffer): void => {
      chunks.push(chunk);
      size += chunk.length;
      while (chunks.length > 1 && size - (chunks[0]?.length ?? 0) >= maxBytes) {
        size -= chunks.shift()?.length ?? 0;
      }
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let isTimedOut = false;
    const timer = setTimeout(() => {
      isTimedOut = true;
      // The whole process group, so `zsh -lc` does not leave its children running.
      try {
        process.kill(-(child.pid ?? 0), 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, c.timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: isTimedOut ? null : (code ?? 1), output: tail(Buffer.concat(chunks).toString('utf8'), maxBytes) });
    });
  });

const defaultDeps: WorkspaceDeps = { run: runCommand, listDir: (dir) => readdir(dir), now: Date.now, home: homedir(), confirmOpen: async () => {}, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads `simctl list devices -j` and picks the simulator a workspace VM offers: the booted one, else the first iOS one. */
export function pickSimulator(listJson: string): WorkspaceSimulator | null {
  const parsed: unknown = JSON.parse(listJson);
  if (!isRecord(parsed) || !isRecord(parsed.devices)) {
    return null;
  }
  const found: WorkspaceSimulator[] = [];
  for (const [runtime, list] of Object.entries(parsed.devices)) {
    const version = /SimRuntime\.iOS-([\d-]+)$/.exec(runtime)?.[1];
    if (!version || !Array.isArray(list)) {
      continue;
    }
    for (const d of list.filter(isRecord)) {
      if (typeof d.udid === 'string' && typeof d.name === 'string' && d.isAvailable !== false) {
        found.push({ udid: d.udid, name: d.name, os: version.replace(/-/g, '.'), isBooted: d.state === 'Booted' });
      }
    }
  }
  return found.find((d) => d.isBooted) ?? found[0] ?? null;
}

export class Workspace {
  readonly opts: WorkspaceOptions;
  private deps: WorkspaceDeps;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: WorkspaceOptions, deps: Partial<WorkspaceDeps> = {}) {
    this.opts = opts;
    this.deps = { ...defaultDeps, ...deps };
  }

  async simulator(): Promise<WorkspaceSimulator> {
    const listed = await this.must('xcrun', ['simctl', 'list', 'devices', '-j'], SIMCTL_TIMEOUT_MS, 'NO_SIMULATOR', this.opts.repo, FULL_OUTPUT_BYTES);
    const found = pickSimulator(listed);
    if (!found) {
      throw new ToolError('NO_SIMULATOR', 'This VM has no iOS simulator. Create one in the VM image with the debug build installed.');
    }
    return found;
  }

  /** Checkouts and commands run one at a time, so a command never sees a half-done checkout. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  checkout(udid: string, target: CheckoutTarget): Promise<CheckoutResult> {
    return this.serial(() => this.doCheckout(udid, target));
  }

  exec(command: string, timeoutS?: number): Promise<ExecResult> {
    return this.serial(() => this.doExec(command, timeoutS));
  }

  private async doCheckout(udid: string, target: CheckoutTarget): Promise<CheckoutResult> {
    const started = this.deps.now();
    const deadline = started + CHECKOUT_TIMEOUT_MS;
    const left = (capMs: number): number => {
      const ms = Math.min(capMs, deadline - this.deps.now());
      if (ms <= 0) {
        throw new ToolError('CHECKOUT_TIMEOUT', `The checkout took longer than ${CHECKOUT_TIMEOUT_MS / 60_000} minutes.`);
      }
      return ms;
    };
    let refspec: string;
    if (target.pr !== undefined) {
      if (!Number.isInteger(target.pr) || target.pr <= 0) {
        throw new ToolError('BAD_CHECKOUT', '`pr` is a pull request number, such as 1234.');
      }
      refspec = `pull/${target.pr}/merge`;
    } else {
      if (!isGitRef(target.ref)) {
        throw new ToolError('BAD_CHECKOUT', '`ref` is a branch, tag or commit. It cannot start with "-" or contain "..".');
      }
      refspec = target.ref;
    }
    const repo = this.opts.repo;
    const before = (await this.must('git', ['rev-parse', 'HEAD'], left(GIT_TIMEOUT_MS), 'GIT_FAILED', repo)).trim();
    // GitHub's merge ref is the PR on today's main, so only the PR's own changes can need a native
    // rebuild. A PR with conflicts has none, and falls back to its head.
    const merged = target.pr !== undefined && (await this.deps.run({ file: 'git', args: ['fetch', '--no-tags', 'origin', refspec], cwd: repo, timeoutMs: left(GIT_TIMEOUT_MS) })).exitCode === 0;
    if (!merged) {
      refspec = target.pr !== undefined ? `pull/${target.pr}/head` : refspec;
      await this.must('git', ['fetch', '--no-tags', 'origin', refspec], left(GIT_TIMEOUT_MS), 'GIT_FETCH_FAILED', repo);
    }
    await this.must('git', ['checkout', '--force', 'FETCH_HEAD'], left(GIT_TIMEOUT_MS), 'GIT_CHECKOUT_FAILED', repo);
    const sha = (await this.must('git', ['rev-parse', 'HEAD'], left(GIT_TIMEOUT_MS), 'GIT_FAILED', repo)).trim();
    const changed = before === sha ? [] : (await this.must('git', ['diff', '--name-only', before, sha], left(GIT_TIMEOUT_MS), 'GIT_FAILED', repo, FULL_OUTPUT_BYTES)).split('\n').filter(Boolean);
    const rebuilt = needsRebuild(changed, this.opts.nativePaths);
    if (rebuilt) {
      await this.rebuild(udid, left);
    }
    await this.open(udid, left(SIMCTL_TIMEOUT_MS));
    return { ref: refspec, sha, rebuilt, ms: this.deps.now() - started };
  }

  /** open restarts the app; a dev client opens on the workspace's Metro. */
  async open(udid: string, timeoutMs = SIMCTL_TIMEOUT_MS): Promise<void> {
    await this.deps.run({ file: 'xcrun', args: ['simctl', 'terminate', udid, this.opts.bundleId], cwd: this.opts.repo, timeoutMs });
    await this.must('xcrun', ['simctl', 'launch', udid, this.opts.bundleId], timeoutMs, 'LAUNCH_FAILED');
    if (!this.opts.devClientUrl) {
      return;
    }
    // iOS asks "Open in <app>?" for a custom-scheme link unless that app is already in front.
    await this.deps.sleep(LAUNCH_SETTLE_MS);
    await this.must('xcrun', ['simctl', 'openurl', udid, this.opts.devClientUrl], timeoutMs, 'LAUNCH_FAILED');
    await this.deps.confirmOpen(udid);
  }

  private async rebuild(udid: string, left: (capMs: number) => number): Promise<void> {
    const repo = this.opts.repo;
    const xcworkspace = isAbsolute(this.opts.xcodeWorkspace) ? this.opts.xcodeWorkspace : join(repo, this.opts.xcodeWorkspace);
    const derived = join(this.deps.home, 'DerivedData');
    // The app is its own pnpm workspace and its ios folder is generated: <app>/ios/<name>.xcworkspace.
    const iosDir = dirname(xcworkspace);
    const appDir = dirname(iosDir);
    await this.must('pnpm', ['install', '--frozen-lockfile'], left(CHECKOUT_TIMEOUT_MS), 'INSTALL_FAILED', appDir);
    await this.must('npx', ['expo', 'prebuild', '--platform', 'ios', '--no-install'], left(CHECKOUT_TIMEOUT_MS), 'PREBUILD_FAILED', appDir);
    await this.must('pod', ['install'], left(CHECKOUT_TIMEOUT_MS), 'POD_INSTALL_FAILED', iosDir);
    await this.must(
      'xcodebuild',
      ['-workspace', xcworkspace, '-scheme', this.opts.scheme, '-configuration', 'Debug', '-sdk', 'iphonesimulator', '-derivedDataPath', derived, 'build'],
      left(CHECKOUT_TIMEOUT_MS),
      'BUILD_FAILED',
      repo,
    );
    const products = join(derived, 'Build', 'Products', 'Debug-iphonesimulator');
    const apps = (await this.deps.listDir(products).catch(() => [])).filter((f) => f.endsWith('.app'));
    const app = apps.find((f) => f === `${this.opts.scheme}.app`) ?? (apps.length === 1 ? apps[0] : undefined);
    if (!app) {
      throw new ToolError('NO_APP', `The build finished but ${products} holds ${apps.length ? `several apps (${apps.join(', ')}) and none is named ${this.opts.scheme}.app` : 'no .app'}.`);
    }
    await this.must('xcrun', ['simctl', 'install', udid, join(products, app)], left(SIMCTL_TIMEOUT_MS), 'INSTALL_FAILED');
  }

  private async doExec(command: string, timeoutS?: number): Promise<ExecResult> {
    if (!command.trim()) {
      throw new ToolError('BAD_COMMAND', 'Send a command to run.');
    }
    const seconds = Math.min(timeoutS ?? EXEC_DEFAULT_S, EXEC_MAX_S);
    const out = await this.deps.run({ file: 'zsh', args: ['-lc', command], cwd: this.opts.repo, timeoutMs: seconds * 1000 });
    if (out.exitCode === null) {
      return { exitCode: 124, output: tail(`${out.output}\n[devicepool: stopped after ${seconds} s]\n`) };
    }
    return { exitCode: out.exitCode, output: tail(out.output) };
  }

  /** Runs a step that must succeed and returns its output; a failure names the step and ends with its last lines. */
  private async must(file: string, args: string[], timeoutMs: number, code: string, cwd: string = this.opts.repo, maxBytes?: number): Promise<string> {
    const shown = `${file} ${args.join(' ')}`;
    const out = await this.deps.run({ file, args, cwd, timeoutMs, ...(maxBytes ? { maxBytes } : {}) }).catch((err: unknown) => {
      throw new ToolError(code, `Could not run ${shown}: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (out.exitCode === null) {
      throw new ToolError(code, `${shown} did not finish within ${Math.round(timeoutMs / 1000)} s.\n${tail(out.output, 4000)}`);
    }
    if (out.exitCode !== 0) {
      throw new ToolError(code, `${shown} failed with exit code ${out.exitCode}.\n${tail(out.output, 4000)}`);
    }
    return out.output;
  }
}
