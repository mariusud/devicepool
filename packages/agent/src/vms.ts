import { execFile, execFileSync, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { freemem, homedir, totalmem } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Apple's macOS license allows two macOS guests per host, and Virtualization.framework enforces it.
export const MAX_MACOS_VMS = 2;
export const HEADROOM_GB = 2;
const GB = 1024 ** 3;

export type TartVm = { name: string; isLocal: boolean; isRunning: boolean };
export type VmProcess = { exited: Promise<void>; kill: () => void };
export type TartRunner = {
  list(): Promise<TartVm[]>;
  clone(image: string, name: string): Promise<void>;
  set(name: string, opts: { cpus?: number; memoryMb: number }): Promise<void>;
  run(name: string, dirs: string[]): VmProcess;
  stop(name: string): Promise<void>;
  delete(name: string): Promise<void>;
};

export type VmOptions = {
  image: string;
  prefix?: string;
  warm?: number;
  max?: number;
  memoryGb?: number;
  /** Memory left free for the host beside a new VM. */
  headroomGb?: number;
  cpus?: number;
  tart: TartRunner;
  log: (line: string) => void;
  signal: AbortSignal;
  intervalMs?: number;
  freeBytes?: () => number;
  /** Host folders shared into each VM, as tart's --dir NAME:PATH[:ro]. */
  dirs?: string[];
};

/** availableBytes is memory a VM can take. On macOS, freemem() counts only idle pages, so it
 * reads the kernel's own free percentage, which includes memory the system can reclaim. */
export function availableBytes(): number {
  if (process.platform !== 'darwin') {
    return freemem();
  }
  try {
    const out = execFileSync('memory_pressure', { encoding: 'utf8' });
    const percent = Number(/free percentage:\s*(\d+)%/.exec(out)?.[1]);
    return Number.isFinite(percent) ? (totalmem() * percent) / 100 : freemem();
  } catch {
    return freemem();
  }
}

export function findTart(path: string = process.env.PATH ?? '', home: string = homedir()): string | null {
  const dirs = [...path.split(delimiter).filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin')];
  for (const dir of dirs) {
    const file = join(dir, 'tart');
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      continue;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseTartList(json: string): TartVm[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) {
    throw new Error('tart list --format json did not print a list');
  }
  const vms: TartVm[] = [];
  for (const row of parsed) {
    if (!isRecord(row) || typeof row.Name !== 'string') {
      continue;
    }
    const isRunning = row.Running === true || row.State === 'running';
    vms.push({ name: row.Name, isLocal: typeof row.Source !== 'string' || row.Source.toLowerCase() === 'local', isRunning });
  }
  return vms;
}

export function tartRunner(tart: string): TartRunner {
  return {
    list: async () => parseTartList((await run(tart, ['list', '--format', 'json'])).stdout),
    clone: async (image, name) => {
      await run(tart, ['clone', image, name]);
    },
    set: async (name, opts) => {
      const args = ['set', name, '--memory', String(opts.memoryMb)];
      if (opts.cpus !== undefined) {
        args.push('--cpu', String(opts.cpus));
      }
      await run(tart, args);
    },
    run: (name, dirs) => {
      // Its own process group, so Ctrl-C reaches the supervisor and not the VM; the supervisor stops it.
      const child = spawn(tart, ['run', '--no-graphics', ...dirs.map((d) => `--dir=${d}`), name], { stdio: 'ignore', detached: true });
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      });
      return { exited, kill: () => child.kill() };
    },
    stop: async (name) => {
      await run(tart, ['stop', name]);
    },
    delete: async (name) => {
      await run(tart, ['delete', name]);
    },
  };
}

type Owned = { process: VmProcess; isExited: boolean };

export type VmSupervisor = { tick(): Promise<void>; shutdown(): Promise<void>; owned(): string[] };

export function vmSupervisor(opts: VmOptions): VmSupervisor {
  const prefix = opts.prefix ?? 'dp-ws-';
  const warm = opts.warm ?? 1;
  const max = opts.max ?? 1;
  const memoryGb = opts.memoryGb ?? 8;
  const headroomGb = opts.headroomGb ?? HEADROOM_GB;
  const freeBytes = opts.freeBytes ?? availableBytes;
  const { tart, log } = opts;
  const owned = new Map<string, Owned>();
  let lastRefusal: string | null = null;

  const refuse = (reason: string): void => {
    if (reason !== lastRefusal) {
      log(`Not starting a workspace VM: ${reason}`);
    }
    lastRefusal = reason;
  };

  const remove = async (name: string): Promise<void> => {
    try {
      await tart.delete(name);
      owned.delete(name);
      log(`Deleted ${name}.`);
    } catch (err) {
      log(`Could not delete ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const start = async (): Promise<void> => {
    const name = `${prefix}${randomBytes(3).toString('hex')}`;
    log(`Cloning ${opts.image} to ${name}...`);
    await tart.clone(opts.image, name);
    try {
      await tart.set(name, { memoryMb: memoryGb * 1024, ...(opts.cpus !== undefined ? { cpus: opts.cpus } : {}) });
      const child = tart.run(name, opts.dirs ?? []);
      const entry: Owned = { process: child, isExited: false };
      owned.set(name, entry);
      void child.exited.then(() => {
        entry.isExited = true;
      });
      log(`Started ${name}.`);
    } catch (err) {
      await remove(name);
      throw err;
    }
  };

  const tick = async (): Promise<void> => {
    const vms = await tart.list();
    // An owned VM runs while its `tart run` process does; tart list may not say "running" yet.
    const isRunning = (vm: TartVm): boolean => {
      const mine = owned.get(vm.name);
      return mine ? !mine.isExited : vm.isRunning;
    };
    for (const vm of vms) {
      if (vm.isLocal && vm.name.startsWith(prefix) && !isRunning(vm)) {
        if (vm.isRunning) {
          await tart.stop(vm.name).catch(() => {});
        }
        await remove(vm.name);
      }
    }
    for (const [name, mine] of owned) {
      if (mine.isExited && !vms.some((vm) => vm.name === name)) {
        owned.delete(name);
      }
    }
    const listed = new Set(vms.map((vm) => vm.name));
    const running = vms.filter(isRunning).map((vm) => vm.name);
    running.push(...[...owned].filter(([name, mine]) => !mine.isExited && !listed.has(name)).map(([name]) => name));
    const workspaces = running.filter((name) => name.startsWith(prefix)).length;
    if (workspaces >= warm || workspaces >= max) {
      lastRefusal = null;
      return;
    }
    if (running.length >= MAX_MACOS_VMS) {
      refuse(`${running.length} macOS VMs already run on this Mac (${running.join(', ')}), and macOS allows ${MAX_MACOS_VMS}.`);
      return;
    }
    const free = freeBytes() / GB;
    if (free < memoryGb + headroomGb) {
      refuse(`${free.toFixed(1)} GB of memory is free, and a VM needs ${memoryGb} GB plus ${headroomGb} GB headroom. Close something or pass a smaller --memory-gb or --headroom-gb.`);
      return;
    }
    lastRefusal = null;
    await start();
  };

  const shutdown = async (): Promise<void> => {
    for (const [name, mine] of [...owned]) {
      if (!mine.isExited) {
        log(`Stopping ${name}...`);
        await tart.stop(name).catch(async () => {
          mine.process.kill();
          await mine.process.exited;
        });
      }
      await remove(name);
    }
  };

  return { tick, shutdown, owned: () => [...owned.keys()] };
}

export async function superviseVms(opts: VmOptions): Promise<void> {
  const supervisor = vmSupervisor(opts);
  const intervalMs = opts.intervalMs ?? 5_000;
  const wait = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(done, intervalMs);
      function done(): void {
        clearTimeout(timer);
        opts.signal.removeEventListener('abort', done);
        resolve();
      }
      opts.signal.addEventListener('abort', done, { once: true });
    });
  while (!opts.signal.aborted) {
    try {
      await supervisor.tick();
    } catch (err) {
      opts.log(`Workspace VMs: ${err instanceof Error ? err.message : String(err)}`);
    }
    await wait();
  }
  await supervisor.shutdown();
}
