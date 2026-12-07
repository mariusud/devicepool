import { parseArgs } from 'node:util';
import { findTart, superviseVms, tartRunner } from '../../agent/src/vms.ts';
import { intOption, usageError } from './args.ts';
import { VMS_OPTIONS } from './options.ts';

export type Workspace = { name: string; repo: string; bundleId: string; scheme: string; xcodeWorkspace: string; nativePaths: string[]; devClientUrl?: string };

type WorkspaceValues = { workspace?: string; repo?: string; 'bundle-id'?: string; scheme?: string; 'xcode-workspace'?: string; 'native-path'?: string[]; 'dev-client-url'?: string };

export function workspaceFrom(values: WorkspaceValues): Workspace | undefined {
  const { workspace: name, repo, 'bundle-id': bundleId, scheme, 'xcode-workspace': xcodeWorkspace } = values;
  if (name === undefined) {
    const keys: (keyof WorkspaceValues)[] = ['repo', 'bundle-id', 'scheme', 'xcode-workspace', 'native-path', 'dev-client-url'];
    const stray = keys.find((key) => values[key] !== undefined);
    if (stray) {
      throw usageError(`--${stray} is for a workspace agent; add --workspace NAME. Run \`devicepool help\`.`);
    }
    return undefined;
  }
  if (!repo || !bundleId || !scheme || !xcodeWorkspace) {
    throw usageError('--workspace needs --repo PATH --bundle-id ID --scheme S --xcode-workspace PATH. Run `devicepool help`.');
  }
  const devClientUrl = values['dev-client-url'];
  return { name, repo, bundleId, scheme, xcodeWorkspace, nativePaths: values['native-path'] ?? [], ...(devClientUrl ? { devClientUrl } : {}) };
}

export async function vmsCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: VMS_OPTIONS });
  if (!values.image) {
    throw usageError('Usage: devicepool vms --image NAME, where NAME is the golden Tart VM (see `tart list`).');
  }
  const warm = intOption('--warm', values.warm, 0);
  const max = intOption('--max', values.max, 1, 2);
  const memoryGb = intOption('--memory-gb', values['memory-gb'], 1);
  const headroomGb = intOption('--headroom-gb', values['headroom-gb'], 0);
  const cpus = intOption('--cpus', values.cpus, 1);
  const tart = findTart();
  if (!tart) {
    throw usageError('Tart is not installed. Install it with `brew install cirruslabs/cli/tart`, then run `devicepool vms` again.');
  }
  const controller = new AbortController();
  const stop = (): void => {
    if (!controller.signal.aborted) {
      console.log('\nStopping: deleting the workspace VMs this command started...');
      controller.abort();
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Keeping ${warm ?? 1} workspace VM${(warm ?? 1) === 1 ? '' : 's'} from ${values.image} running (at most ${max ?? 1}). Press Ctrl-C to stop.`);
  await superviseVms({
    image: values.image,
    tart: tartRunner(tart),
    log: (line) => console.log(`  ${line}`),
    signal: controller.signal,
    dirs: values.dir ?? [],
    ...(warm !== undefined ? { warm } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(memoryGb !== undefined ? { memoryGb } : {}),
    ...(headroomGb !== undefined ? { headroomGb } : {}),
    ...(cpus !== undefined ? { cpus } : {}),
  });
}
