import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, totalmem, cpus, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import {
  PROTOCOL_VERSION,
  type Action,
  type ActionResult,
  type AgentDevice,
  type AgentMessage,
  type BrokerMessage,
  type DeviceImage,
  type ElementSelector,
  type Frame,
  type MaestroResult,
  type Op,
  type KeyModifier,
  type TouchPhase,
  type UiNode,
} from '@devicepool/protocol';
import * as sim from './drivers/ios/index.ts';
import { cursor, LeaseTools, pageLimit } from './drivers/devtools.ts';
import type { JsTools } from './drivers/cdp.ts';
import { ToolError } from './drivers/tool-error.ts';
import { overdue } from './connect.ts';
import { acquireLock, releaseOnExit } from './lock.ts';
import { METRO_PORT, registerWithDnsSd, Tunnels } from './tunnels.ts';
import { xcuitest } from './xcuitest.ts';
import { Workspace, type WorkspaceOptions } from './workspace.ts';

const run = promisify(execFile);

export type AgentOptions = {
  send: (m: AgentMessage) => void;
  log?: (line: string) => void;
  maxDevices?: number;
  warm?: number;
  model?: string;
  brokerUrl: string;
  /** Offer the one simulator of a workspace VM (repo checkout, debug build, Metro) instead of a pool of clones. */
  workspace?: WorkspaceOptions;
  /** Exit with code 0 once the first lease ends. */
  once?: boolean;
};

type Device = AgentDevice & { leaseId: string | null; screen: Frame | null; simName?: string };

type Golden = { udid: string; model: string; os: string };

type Stream = { jpeg: { shouldStop: boolean } | null; h264: Promise<sim.ScreenStream> | null; shouldStreamH264: boolean };

type Recording = { dir: string; uploads: { video: string; log: string; screenshot: string }; log: sim.AppLog; finished: Promise<void> | null };

export function onScreen(p: unknown): asserts p is [number, number] {
  if (!Array.isArray(p) || p.length !== 2) {
    throw new OpError('BAD_POINT', `A point is [x, y] as fractions of the screen, such as [0.5, 0.8], not ${JSON.stringify(p)}.`);
  }
  if (!p.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1)) {
    throw new OpError('POINT_OFF_SCREEN', `The point [${p.join(', ')}] is off the screen. Points are fractions of the screen from 0 to 1, such as [0.5, 0.8].`);
  }
}

export function spareDevice(
  devices: { deviceId: string; state: string; image?: string | undefined; leaseId: string | null }[],
  wanted: (string | undefined)[],
  maxDevices: number,
  canBuild: (image: string | undefined) => boolean,
): string | null {
  if (devices.length < maxDevices) {
    return null;
  }
  const missing = wanted.filter((image) => canBuild(image) && !devices.some((d) => d.image === image && d.state !== 'busy'));
  if (!missing.length) {
    return null;
  }
  return devices.find((d) => d.state === 'ready' && !d.leaseId && !wanted.includes(d.image))?.deviceId ?? null;
}

export class OpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** An image leased within this long stays warm, so its next lease does not wait for a clone. */
export const RECENT_LEASE_MS = 24 * 60 * 60_000;

/** keepWarm lists the images to keep a ready device of: the ones waiting leases want, then the ones
 * leased lately. Empty means no history yet, and every image gets a ready device. */
export function keepWarm(wanted: (string | undefined)[], leasedAt: Map<string | undefined, number>, now: number): (string | undefined)[] {
  const recent = [...leasedAt].filter(([, at]) => now - at < RECENT_LEASE_MS).map(([image]) => image);
  return [...new Set([...wanted, ...recent])];
}

// About 2.5 GB per booted simulator, keeping 8 GB for macOS.
export function defaultMaxDevices(memoryBytes = totalmem(), cores = cpus().length): number {
  const byMemory = Math.floor((memoryBytes / 2 ** 30 - 8) / 2.5);
  return Math.max(1, Math.min(byMemory, Math.floor(cores / 2)));
}

export class Agent {
  private devices = new Map<string, Device>();
  private golden: Golden | null = null;
  private images = new Map<string, sim.ImageSlot>();
  private retiring: string[] = [];
  private cloneOf = new Map<string, string>();
  private imageWork: Promise<void> = Promise.resolve();
  private buildingImage: string | null = null;
  private isFilling = false;
  private streams = new Map<string, Stream>();
  private fingers = new Set<string>();
  private inputs = new Map<string, Promise<void>>();
  private wanted: (string | undefined)[] = [];
  private leasedAt = new Map<string | undefined, number>();
  private kept = new Set<string>();
  private isStopped = false;
  private tunnels: Tunnels;
  private recordings = new Map<string, Recording>();
  private tools = new LeaseTools();
  private workspace: Workspace | null;
  private workspaceOffer: { model: string; os: string; workspace: string } | null = null;
  readonly maxDevices: number;
  readonly warm: number;

  private opts: AgentOptions;
  private releaseLock: (() => void) | null = null;

  constructor(opts: AgentOptions) {
    this.opts = opts;
    this.maxDevices = opts.maxDevices ?? defaultMaxDevices();
    this.warm = Math.min(opts.warm ?? 1, this.maxDevices);
    this.tunnels = new Tunnels(opts.send, { shared: { port: METRO_PORT, register: registerWithDnsSd } });
    this.workspace = opts.workspace ? new Workspace(opts.workspace, { confirmOpen: confirmOpenPrompt }) : null;
  }

  private log(line: string): void {
    (this.opts.log ?? console.log)(line);
  }

  private deadlines = new Map<string, number>();

  endOverdue(now: number, graceMs: number): void {
    for (const leaseId of overdue(this.deadlines, now, graceMs)) {
      this.log(`Lease ${leaseId} is past its deadline and the broker is unreachable. Ending and wiping it.`);
      this.background(`Ending lease ${leaseId}`, this.endLease(leaseId));
    }
  }

  private background(what: string, work: Promise<unknown>): void {
    work.catch((err: unknown) => this.log(`${what} failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  async start(): Promise<void> {
    this.releaseLock = releaseOnExit(acquireLock(join(dirname(sim.SOCKET_DIR), `${basename(sim.SOCKET_DIR)}.lock`)));
    sim.screenBinary().catch((err: Error) => this.log(`${err.message} Streams will use the idb video stream, or JPEG if that fails too.`));
    await sim.stopLeftoverCompanions();
    if (this.workspace) {
      await this.startWorkspace(this.workspace);
      return;
    }
    for (const d of await sim.listOwned()) {
      if (!d.name.startsWith(`${sim.NAME_PREFIX}golden-`)) {
        this.log(`Deleting leftover device ${d.name}`);
        await sim.shutdown(d.udid).catch(() => {});
        await sim.remove(d.udid).catch(() => {});
      }
    }
    this.golden = await this.ensureGolden();
    await this.hello();
    this.background('Filling the pool', this.fill());
  }

  /** The VM is thrown away after its lease, so its simulator is used as it is: no golden, no clones, no wipe. */
  private async startWorkspace(ws: Workspace): Promise<void> {
    const found = await ws.simulator();
    await sim.boot(found.udid);
    const name = ws.opts.name;
    this.workspaceOffer = { model: found.name, os: found.os, workspace: name };
    this.devices.set(found.udid, { deviceId: found.udid, model: found.name, os: found.os, workspace: name, simName: found.name, state: 'ready', leaseId: null, screen: null });
    this.log(`Workspace ${name} ready: ${found.name}, iOS ${found.os}, repo ${ws.opts.repo}`);
    await this.hello();
    this.background(`Opening ${ws.opts.bundleId}`, ws.open(found.udid));
  }

  async hello(): Promise<void> {
    if (this.workspaceOffer) {
      this.opts.send({
        type: 'hello',
        protocol: PROTOCOL_VERSION,
        hostName: hostname(),
        versions: await sim.versions(),
        memoryBytes: totalmem(),
        offers: [this.workspaceOffer],
        devices: this.inventory(),
        leases: [...this.devices.values()].flatMap((d) => (d.leaseId ? [d.leaseId] : [])),
      });
      return;
    }
    if (!this.golden) {
      return;
    }
    this.opts.send({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      hostName: hostname(),
      versions: await sim.versions(),
      memoryBytes: totalmem(),
      offers: [{ model: this.golden.model, os: this.golden.os }, ...this.imageOffers()],
      devices: this.inventory(),
      leases: [...this.devices.values()].flatMap((d) => (d.leaseId ? [d.leaseId] : [])),
    });
    for (const slot of this.images.values()) {
      this.sendImageStatus(slot);
    }
  }

  private sendImageStatus(slot: sim.ImageSlot): void {
    const status = sim.imageStatus(slot, this.buildingImage === slot.image.name);
    if (status) {
      this.opts.send(status);
    }
  }

  private resolve(path: string): string {
    return new URL(path, this.opts.brokerUrl).toString();
  }

  async stop(): Promise<void> {
    this.isStopped = true;
    this.tunnels.stopAll();
    this.tools.closeAll();
    for (const leaseId of this.streams.keys()) {
      await this.endStreams(leaseId);
    }
    for (const d of this.devices.values()) {
      if (this.workspace) {
        continue;
      }
      await sim.shutdown(d.deviceId).catch(() => {});
      await sim.remove(d.deviceId).catch(() => {});
    }
    this.devices.clear();
    this.releaseLock?.();
    this.releaseLock = null;
  }

  private imageOffers(): { model: string; os: string; image: string }[] {
    const g = this.golden;
    return g ? sim.readyImages(this.images).map((image) => ({ model: g.model, os: g.os, image })) : [];
  }

  private async setImages(images: DeviceImage[]): Promise<void> {
    const offered = JSON.stringify(this.imageOffers());
    const plan = sim.planImages(this.images, images);
    this.images = plan.slots;
    this.retiring.push(...plan.retire);
    for (const d of [...this.devices.values()]) {
      if (d.image !== undefined && plan.drop.includes(d.image) && d.state === 'ready') {
        this.devices.delete(d.deviceId);
        await sim.shutdown(d.deviceId).catch(() => {});
        await sim.remove(d.deviceId).catch(() => {});
      }
    }
    if (plan.drop.length) {
      this.publish();
    }
    await this.retireGoldens();
    if (JSON.stringify(this.imageOffers()) !== offered) {
      await this.hello();
    }
    await this.buildImages();
  }

  private async retireGoldens(): Promise<void> {
    const live = new Set(this.devices.keys());
    for (const [device] of this.cloneOf) {
      if (!live.has(device)) {
        this.cloneOf.delete(device);
      }
    }
    const done = sim.retirable(this.retiring, this.cloneOf, live);
    this.retiring = this.retiring.filter((u) => !done.includes(u));
    for (const udid of done) {
      await sim.remove(udid).catch((err) => this.log(`Could not delete an old image device: ${err}`));
    }
  }

  private async buildImages(): Promise<void> {
    const base = this.golden;
    if (!base) {
      return;
    }
    let offered = JSON.stringify(this.imageOffers());
    const owned = await sim.listOwned();
    const names = new Set([...this.images.values()].map((s) => sim.goldenImageName(s.image.id, base.model, base.os)));
    for (const d of owned) {
      if (d.name.startsWith(`${sim.NAME_PREFIX}golden-image-`) && !names.has(d.name) && !this.retiring.includes(d.udid) && !this.kept.has(d.udid)) {
        await sim.remove(d.udid).catch(() => {});
      }
    }
    for (const slot of this.images.values()) {
      if (slot.golden || slot.failed || this.isStopped) {
        continue;
      }
      const name = sim.goldenImageName(slot.image.id, base.model, base.os);
      const existing = owned.find((d) => d.name === name);
      if (existing) {
        slot.golden = existing.udid;
        this.kept.delete(existing.udid);
        this.retiring = this.retiring.filter((u) => u !== existing.udid);
        continue;
      }
      if (slot.image.captured) {
        slot.failed = true;
        slot.message = 'This image was captured from a device on another Mac. Only that Mac can hand it out.';
        this.sendImageStatus(slot);
        continue;
      }
      this.log(`Building image ${slot.image.name}.`);
      this.buildingImage = slot.image.name;
      this.sendImageStatus(slot);
      let udid: string | null = null;
      try {
        udid = await sim.clone(base.udid, name);
        await sim.buildImage(udid, slot.image, sim.imageSteps((u, app) => this.install(u, app.url, app.sha256)));
        slot.golden = udid;
        this.buildingImage = null;
        this.log(`Image ${slot.image.name} is ready.`);
        await this.hello();
        offered = JSON.stringify(this.imageOffers());
      } catch (err) {
        slot.failed = true;
        slot.message = err instanceof Error ? err.message : String(err);
        this.buildingImage = null;
        this.log(`Image ${slot.image.name} failed to build: ${slot.message}`);
        this.sendImageStatus(slot);
        if (udid) {
          await sim.remove(udid).catch(() => {});
        }
      }
    }
    if (JSON.stringify(this.imageOffers()) !== offered) {
      await this.hello();
    }
    this.background('Filling the pool', this.fill());
  }

  private async ensureGolden(): Promise<Golden> {
    const runtime = (await sim.runtimes()).sort((a, b) => compareVersions(a.version, b.version)).at(-1);
    if (!runtime) {
      throw new OpError('NO_RUNTIME', 'No iOS simulator runtime is installed. Install one in Xcode > Settings > Components.');
    }
    const types = await sim.deviceTypes();
    const wanted = this.opts.model;
    const type =
      (wanted ? types.find((t) => t.name.toLowerCase() === wanted.toLowerCase()) : undefined) ??
      types.filter((t) => /^iPhone \d+$/.test(t.name)).sort((a, b) => compareVersions(a.name.slice(7), b.name.slice(7))).at(-1) ??
      types[0];
    if (!type) {
      throw new OpError('NO_DEVICE_TYPE', 'Xcode lists no iPhone device types.');
    }
    const name = `${sim.NAME_PREFIX}golden-${type.name.replace(/\s+/g, '-')}-${runtime.version}`;
    const existing = (await sim.listOwned()).find((d) => d.name === name);
    if (existing) {
      await sim.shutdown(existing.udid);
      return { udid: existing.udid, model: type.name, os: runtime.version };
    }
    this.log(`Preparing ${type.name} on iOS ${runtime.version}. The first boot takes about a minute.`);
    const udid = await sim.create(name, type.identifier, runtime.identifier);
    await sim.prepareGolden(udid);
    return { udid, model: type.name, os: runtime.version };
  }

  private inventory(): (AgentDevice & { capture: sim.CapturePath | null })[] {
    return [...this.devices.values()].map(({ deviceId, model, os, state, image, workspace }) => ({ deviceId, model, os, state, image, ...(workspace ? { workspace } : {}), capture: sim.capturePath(deviceId) }));
  }

  private publish(): void {
    this.opts.send({ type: 'inventory', devices: this.inventory() });
  }

  private async fill(): Promise<void> {
    if (this.workspace) {
      return;
    }
    this.background('Retiring old images', this.retireGoldens());
    if (this.isFilling || this.isStopped || !this.golden) {
      return;
    }
    this.isFilling = true;
    try {
      for (;;) {
        const all = [...this.devices.values()];
        const warmImages = keepWarm(this.wanted, this.leasedAt, Date.now());
        if (this.isStopped) {
          break;
        }
        if (all.length >= this.maxDevices) {
          // A full pool swaps an idle device nobody leases for one of an image people do.
          const spare = spareDevice(all, warmImages, this.maxDevices, (image) => image === undefined || Boolean(this.images.get(image)?.golden));
          const d = spare ? this.devices.get(spare) : undefined;
          if (!d) {
            break;
          }
          this.log(`Replacing an idle device with one of a recently leased image`);
          await this.wipe(d);
          continue;
        }
        const targets: { image: string | undefined; golden: Golden }[] = [{ image: undefined, golden: this.golden }];
        for (const slot of this.images.values()) {
          if (slot.golden && !slot.failed) {
            targets.push({ image: slot.image.name, golden: { ...this.golden, udid: slot.golden } });
          }
        }
        targets.sort((a, b) => Number(this.wanted.includes(b.image)) - Number(this.wanted.includes(a.image)));
        const target = targets.filter((t) => !warmImages.length || warmImages.includes(t.image)).find((t) => all.filter((d) => d.state === 'ready' && d.image === t.image).length < this.warm);
        if (!target) {
          break;
        }
        const { golden: g, image } = target;
        const udid = await sim.clone(g.udid, `${sim.NAME_PREFIX}${Date.now().toString(36)}`);
        this.cloneOf.set(udid, g.udid);
        this.devices.set(udid, { deviceId: udid, model: g.model, os: g.os, image, state: 'wiping', leaseId: null, screen: null });
        try {
          await sim.boot(udid);
          await sim.describe(udid).catch(() => {});
          await sim.screenshot(udid, 'jpeg', 800).catch(() => {});
          const isStale = image !== undefined && this.images.get(image)?.golden !== g.udid;
          if (this.isStopped || isStale) {
            this.devices.delete(udid);
            await sim.shutdown(udid).catch(() => {});
            await sim.remove(udid).catch(() => {});
            if (this.isStopped) {
              break;
            }
            continue;
          }
          this.devices.set(udid, { deviceId: udid, model: g.model, os: g.os, image, state: 'ready', leaseId: null, screen: null });
          this.log(`Device ready: ${g.model}, iOS ${g.os}${image ? `, image ${image}` : ''}`);
        } catch (err) {
          this.log(`A new device failed to boot: ${err instanceof Error ? err.message : err}`);
          this.devices.delete(udid);
          await sim.remove(udid).catch(() => {});
          break;
        }
        this.publish();
      }
    } finally {
      this.isFilling = false;
    }
  }

  receive(m: BrokerMessage): void {
    if (m.type === 'lease.prepare') {
      const d = this.devices.get(m.deviceId);
      if (!d || d.state !== 'ready') {
        this.respondError(m.id, 'DEVICE_NOT_READY', 'That device is not ready.');
        return;
      }
      d.leaseId = m.leaseId;
      this.leasedAt.set(d.image, Date.now());
      this.deadlines.set(m.leaseId, m.deadline);
      d.state = 'busy';
      this.publish();
      this.opts.send({ type: 'response', id: m.id, ok: true });
      this.background('Filling the pool', this.fill());
    } else if ((m.type === 'pool' || m.type === 'images') && this.workspace) {
      return;
    } else if (m.type === 'pool') {
      this.wanted = m.want.map((w) => w.image);
      this.background('Making room for a waiting lease', this.makeRoom());
    } else if (m.type === 'images') {
      const images = m.images;
      this.imageWork = this.imageWork.then(() => this.setImages(images)).catch((err) => this.log(`Images: ${err instanceof Error ? err.message : err}`));
    } else if (m.type === 'stream.start') {
      this.background(`Starting the ${m.codec} stream for lease ${m.leaseId}`, m.codec === 'h264' ? this.streamH264(m.leaseId) : this.streamJpeg(m.leaseId));
    } else if (m.type === 'stream.stop') {
      this.stopStream(m.leaseId, m.codec);
    } else if (m.type === 'tunnel.start') {
      if (this.held(m.leaseId)) {
        this.tunnels.start(m.id, m.leaseId, m.ports);
      } else {
        this.respondError(m.id, 'LEASE_NOT_HELD', 'This Mac holds no device for that lease.');
      }
    } else if (m.type === 'tunnel.stop') {
      this.tunnels.stop(m.leaseId);
    } else if (m.type === 'tunnel.data') {
      this.tunnels.data(m.leaseId, m.conn, m.data);
    } else if (m.type === 'tunnel.close') {
      this.tunnels.close(m.leaseId, m.conn);
    } else if (m.type === 'stream.touch') {
      this.touch(m.leaseId, m.phase, m.point);
    } else if (m.type === 'stream.type') {
      this.typeLive(m.leaseId, m.text);
    } else if (m.type === 'stream.key') {
      this.keyLive(m.leaseId, m.key, m.modifiers);
    } else if (m.type === 'stream.keyframe') {
      this.background(`Asking for a keyframe for lease ${m.leaseId}`, Promise.resolve(this.streams.get(m.leaseId)?.h264?.then((h) => h.keyframe())));
    } else if (m.type === 'lease.end') {
      this.background(`Ending lease ${m.leaseId}`, this.endLease(m.leaseId));
    } else if (m.type === 'op') {
      this.background(`Running an operation for lease ${m.leaseId}`, this.op(m.id, m.leaseId, m.body));
    } else if (m.type === 'incompatible') {
      this.log(m.message);
    }
  }

  private held(leaseId: string): Device | undefined {
    return [...this.devices.values()].find((d) => d.leaseId === leaseId);
  }

  private streamOf(leaseId: string): Stream {
    let st = this.streams.get(leaseId);
    if (!st) {
      st = { jpeg: null, h264: null, shouldStreamH264: false };
      this.streams.set(leaseId, st);
    }
    return st;
  }

  private stopStream(leaseId: string, codec: 'h264' | 'jpeg'): void {
    const st = this.streams.get(leaseId);
    if (!st) {
      return;
    }
    if (codec === 'h264') {
      st.shouldStreamH264 = false;
      if (!this.recordings.has(leaseId)) {
        void st.h264?.then((h) => h.stop()).catch(() => {});
        st.h264 = null;
      }
    } else if (st.jpeg) {
      st.jpeg.shouldStop = true;
      st.jpeg = null;
    }
  }

  private async endStreams(leaseId: string): Promise<void> {
    await this.finishRecording(leaseId).catch((err: Error) => this.log(`Could not save the recording of lease ${leaseId}: ${err.message}`));
    const st = this.streams.get(leaseId);
    this.streams.delete(leaseId);
    if (st) {
      st.shouldStreamH264 = false;
      if (st.jpeg) {
        st.jpeg.shouldStop = true;
      }
      await st.h264?.then((h) => h.stop()).catch(() => {});
    }
  }

  private screenStream(leaseId: string): Promise<sim.ScreenStream> {
    const st = this.streamOf(leaseId);
    if (st.h264) {
      return st.h264;
    }
    const d = this.held(leaseId);
    if (!d) {
      return Promise.reject(new OpError('LEASE_NOT_HELD', 'This Mac holds no device for that lease.'));
    }
    const started = sim.captureStream(
      d.deviceId,
      (data) => {
        if (st.shouldStreamH264) {
          this.opts.send({ type: 'stream.frame', leaseId, codec: 'h264', data });
        }
      },
      { onPath: () => this.publish() },
    );
    st.h264 = started;
    started.then(
      (stream) =>
        void stream.exited.then((err) => {
          if (st.h264 === started) {
            st.h264 = null;
            if (err && st.shouldStreamH264) {
              this.h264Failed(leaseId, err);
            }
          }
        }),
      () => {
        if (st.h264 === started) {
          st.h264 = null;
        }
      },
    );
    return started;
  }

  private h264Failed(leaseId: string, message: string): void {
    this.log(`H.264 stream failed, falling back to JPEG: ${message}`);
    this.streamOf(leaseId).shouldStreamH264 = false;
    this.opts.send({ type: 'stream.failed', leaseId, codec: 'h264', message });
  }

  private async streamH264(leaseId: string): Promise<void> {
    const st = this.streamOf(leaseId);
    if (st.shouldStreamH264) {
      return;
    }
    st.shouldStreamH264 = true;
    try {
      (await this.screenStream(leaseId)).keyframe();
    } catch (err) {
      this.h264Failed(leaseId, err instanceof Error ? err.message : String(err));
    }
  }

  private async startRecording(d: Device, leaseId: string, uploads: Recording['uploads']): Promise<void> {
    if (this.recordings.has(leaseId)) {
      throw new OpError('ALREADY_RECORDING', 'This lease is already being recorded.');
    }
    for (const url of Object.values(uploads)) {
      if (!/^https?:\/\//.test(this.resolve(url))) {
        throw new OpError('BAD_UPLOAD_URL', 'Upload URLs must be http or https.');
      }
    }
    const screen = await this.screenStream(leaseId);
    const dir = await mkdtemp(join(tmpdir(), 'devicepool-recording-'));
    screen.record(join(dir, 'video.mp4'));
    this.recordings.set(leaseId, { dir, uploads, log: sim.appLog(d.deviceId, join(dir, 'log.ndjson')), finished: null });
  }

  private finishRecording(leaseId: string): Promise<void> {
    const rec = this.recordings.get(leaseId);
    if (!rec) {
      return Promise.resolve();
    }
    rec.finished ??= this.saveRecording(leaseId, rec).finally(() => this.recordings.delete(leaseId));
    return rec.finished;
  }

  private async saveRecording(leaseId: string, rec: Recording): Promise<void> {
    try {
      const d = this.held(leaseId);
      if (d) {
        await writeFile(join(rec.dir, 'screenshot.png'), await sim.screenshot(d.deviceId, 'png')).catch(() => {});
      }
      await rec.log.stop();
      const st = this.streams.get(leaseId);
      await (await st?.h264)?.stopRecording();
      if (st && !st.shouldStreamH264) {
        await st.h264?.then((h) => h.stop()).catch(() => {});
        st.h264 = null;
      }
      for (const [part, file] of [['screenshot', 'screenshot.png'], ['log', 'log.ndjson'], ['video', 'video.mp4']] as const) {
        await upload(part, this.resolve(rec.uploads[part]), join(rec.dir, file));
      }
    } finally {
      await rm(rec.dir, { recursive: true, force: true });
    }
  }

  /** Live input for a lease runs one after another, so a key never overtakes the tap before it. */
  private input(leaseId: string, run: (d: Device) => Promise<void> | void): void {
    const next = (this.inputs.get(leaseId) ?? Promise.resolve())
      .then(async () => {
        const d = this.held(leaseId);
        if (d) {
          await run(d);
        }
      })
      .catch((err: unknown) => {
        this.fingers.delete(leaseId);
        this.log(`Input on lease ${leaseId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    this.inputs.set(leaseId, next);
  }

  private touch(leaseId: string, phase: TouchPhase, point: [number, number]): void {
    this.input(leaseId, async (d) => {
      const [x, y] = await this.toPoints(d, point);
      if (phase !== 'down' && !this.fingers.has(leaseId)) {
        return;
      }
      if (phase === 'up') {
        this.fingers.delete(leaseId);
      } else {
        this.fingers.add(leaseId);
      }
      sim.liveInput(d.deviceId, [sim.touchEvent(x, y, phase === 'up')]);
    });
  }

  private typeLive(leaseId: string, text: string): void {
    this.input(leaseId, async (d) => {
      const events = sim.textEvents(text);
      if (events) {
        sim.liveInput(d.deviceId, events);
      } else {
        await sim.typeText(d.deviceId, text);
      }
    });
  }

  private keyLive(leaseId: string, key: string, modifiers?: KeyModifier[]): void {
    this.input(leaseId, (d) => sim.liveInput(d.deviceId, sim.keyEvents(key, modifiers)));
  }

  private async endLease(leaseId: string): Promise<void> {
    this.fingers.delete(leaseId);
    this.inputs.delete(leaseId);
    this.deadlines.delete(leaseId);
    this.tunnels.stop(leaseId);
    this.tools.close(leaseId);
    await this.endStreams(leaseId).catch((err: unknown) => this.log(`Could not stop the streams of lease ${leaseId}: ${err instanceof Error ? err.message : String(err)}`));
    const d = this.held(leaseId);
    if (!d) {
      return;
    }
    if (this.workspace) {
      await this.endWorkspaceLease(d);
      return;
    }
    await this.wipe(d);
    if (this.opts.once) {
      await this.exitOnce();
    }
  }

  private async endWorkspaceLease(d: Device): Promise<void> {
    d.leaseId = null;
    if (this.opts.once) {
      d.state = 'wiping';
      this.publish();
      await this.exitOnce();
      return;
    }
    d.state = 'ready';
    this.publish();
  }

  private async exitOnce(): Promise<void> {
    this.log('The lease ended and this host serves one lease only. Stopping.');
    await this.stop();
    // Give the last inventory message time to reach the broker.
    setTimeout(() => process.exit(0), 500);
  }

  private async streamJpeg(leaseId: string): Promise<void> {
    const st = this.streamOf(leaseId);
    if (st.jpeg) {
      return;
    }
    const state = { shouldStop: false };
    st.jpeg = state;
    while (!state.shouldStop) {
      const d = this.held(leaseId);
      if (!d) {
        break;
      }
      try {
        const jpeg = await sim.screenshot(d.deviceId, 'jpeg', 800, 60);
        if (!state.shouldStop) {
          this.opts.send({ type: 'stream.frame', leaseId, codec: 'jpeg', data: jpeg });
        }
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async makeRoom(): Promise<void> {
    if (this.isFilling || this.isStopped) {
      return;
    }
    const spare = spareDevice([...this.devices.values()], this.wanted, this.maxDevices, (image) => image === undefined || Boolean(this.images.get(image)?.golden));
    const d = spare ? this.devices.get(spare) : undefined;
    if (!d) {
      this.background('Filling the pool', this.fill());
      return;
    }
    this.log(`Replacing an idle device to serve a waiting lease`);
    await this.wipe(d);
  }

  private async wipe(d: Device): Promise<void> {
    d.leaseId = null;
    d.state = 'wiping';
    this.publish();
    this.devices.delete(d.deviceId);
    await sim.shutdown(d.deviceId).catch(() => {});
    await sim.remove(d.deviceId).catch((err) => this.log(`Could not delete ${d.deviceId}: ${err}`));
    this.publish();
    this.background('Filling the pool', this.fill());
  }

  private respondError(id: number, code: string, message: string): void {
    this.opts.send({ type: 'response', id, ok: false, error: { code, message } });
  }

  private async op(id: number, leaseId: string, body: Op): Promise<void> {
    const d = this.held(leaseId);
    if (!d) {
      this.respondError(id, 'LEASE_NOT_HELD', 'This Mac holds no device for that lease.');
      return;
    }
    try {
      const out = await this.dispatch(d, body);
      this.opts.send({ type: 'response', id, ok: true, ...out });
    } catch (err) {
      const code = err instanceof OpError || err instanceof sim.DriverError || err instanceof ToolError ? err.code : 'OP_FAILED';
      this.respondError(id, code, err instanceof Error ? err.message : String(err));
    }
  }

  private async dispatch(d: Device, body: Op): Promise<{ result?: unknown; binary?: string }> {
    const udid = d.deviceId;
    const leaseId = d.leaseId ?? '';
    switch (body.op) {
      case 'screenshot':
        return { binary: (await sim.screenshot(udid, body.format ?? 'png', body.maxSize)).toString('base64') };
      case 'describe': {
        const ui = await sim.describe(udid);
        d.screen = ui.screen;
        return { result: ui };
      }
      case 'actions': {
        const results: ActionResult[] = [];
        for (const action of body.actions) {
          try {
            await this.act(d, action);
            results.push({ ok: true });
          } catch (err) {
            const code = err instanceof OpError || err instanceof sim.DriverError ? err.code : 'ACTION_FAILED';
            results.push({ ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } });
            break;
          }
        }
        return { result: results };
      }
      case 'install': {
        const installed = await this.install(udid, body.artifactUrl, body.sha256);
        this.tools.noteApp(leaseId, installed.bundleId);
        return { result: installed };
      }
      case 'launch':
        await sim.launch(udid, body.bundleId, body.args);
        this.tools.noteApp(leaseId, body.bundleId);
        return {};
      case 'terminate':
        await sim.terminate(udid, body.bundleId);
        return {};
      case 'uninstall':
        await sim.uninstall(udid, body.bundleId);
        return {};
      case 'openUrl':
        await sim.openUrl(udid, body.url);
        return {};
      case 'useMetro': {
        const tunnel = d.leaseId ? this.tunnels.port(d.leaseId) : undefined;
        if (!tunnel) {
          throw new OpError('NO_METRO_TUNNEL', 'No Metro tunnel is open for this lease. Run `devicepool run ios`, which opens one.');
        }
        await sim.setDefault(udid, body.bundleId, 'RCT_jsLocation', `localhost:${tunnel}`);
        return { result: { url: `http://localhost:${tunnel}` } };
      }
      case 'push':
        await sim.push(udid, body.bundleId, body.payload);
        return {};
      case 'permission':
        await sim.privacy(udid, body.action, body.service, body.bundleId);
        return {};
      case 'location':
        await sim.location(udid, body.lat, body.lon);
        return {};
      case 'clearLocation':
        await sim.location(udid, null);
        return {};
      case 'appearance':
        await sim.appearance(udid, body.mode);
        return {};
      case 'locale':
        await sim.appLocale(udid, body.bundleId, body.language);
        return {};
      case 'maestro':
        return { result: await maestro(udid, body.archive, body.flows, body.env ?? {}) };
      case 'xcuitest':
        return { result: await xcuitest(udid, this.resolve(body.artifactUrl), body.sha256, body.tests) };
      case 'espresso':
        throw new OpError('NOT_ON_IOS', 'Espresso tests run on Android emulators. Lease one with platform android-emulator.');
      case 'recordStart':
        await this.startRecording(d, leaseId, body.uploads);
        return { result: { device: `${d.model}, iOS ${d.os}` } };
      case 'recordStop':
        if (!this.recordings.has(leaseId)) {
          throw new OpError('NOT_RECORDING', 'This Mac has no recording for that lease. It may have restarted.');
        }
        await this.finishRecording(leaseId);
        return {};
      case 'capture': {
        if (this.workspace) {
          throw new OpError('NOT_ON_WORKSPACE', 'A workspace device lives in a VM that is thrown away, so it cannot be saved as an image.');
        }
        if (!this.golden) {
          throw new OpError('NO_GOLDEN', 'This Mac has no base device yet.');
        }
        this.tunnels.stop(leaseId);
        this.tools.close(leaseId);
        await this.endStreams(leaseId);
        if (this.recordings.has(leaseId)) {
          await this.finishRecording(leaseId);
        }
        this.devices.delete(udid);
        this.cloneOf.delete(udid);
        this.kept.add(udid);
        this.publish();
        await sim.shutdown(udid);
        await sim.renameDevice(udid, sim.goldenImageName(body.imageId, this.golden.model, this.golden.os));
        this.log(`Saved the device of lease ${leaseId} as an image.`);
        return {};
      }
      case 'appLog':
        return { result: await this.tools.appLog(leaseId, body, (bundleId) => sim.appLogSource(udid, bundleId)) };
      case 'jsEvaluate':
        return { result: await this.js(d).evaluate(body.expression, body.bundleId) };
      case 'jsConsole':
        return { result: await this.js(d).consolePage(body.bundleId, cursor(body.since), pageLimit(body.limit)) };
      case 'network':
        return { result: await this.js(d).networkPage(body.bundleId, cursor(body.since), pageLimit(body.limit)) };
      case 'orientation':
        return sim.orientation();
      case 'gesture':
        return sim.multiTouch();
      case 'checkout':
        return { result: await this.requireWorkspace().checkout(udid, body) };
      case 'exec':
        return { result: await this.requireWorkspace().exec(body.command, body.timeoutS) };
    }
  }

  private requireWorkspace(): Workspace {
    if (!this.workspace) {
      throw new OpError('NOT_A_WORKSPACE', 'This device is a plain simulator with no repository. Lease a workspace device for checkouts and commands.');
    }
    return this.workspace;
  }

  private js(d: Device): JsTools {
    const leaseId = d.leaseId ?? '';
    return this.tools.js(leaseId, {
      port: () => this.tunnels.port(leaseId),
      matchDevice: async () => {
        const name = d.simName ?? (await sim.deviceName(d.deviceId).catch(() => ''));
        return (listed) => name !== '' && listed === name;
      },
    });
  }

  private async toPoints(d: Device, p: [number, number]): Promise<[number, number]> {
    onScreen(p);
    d.screen ??= (await sim.describe(d.deviceId)).screen;
    return [Math.round(p[0] * d.screen.width), Math.round(p[1] * d.screen.height)];
  }

  private async act(d: Device, a: Action): Promise<void> {
    const udid = d.deviceId;
    switch (a.type) {
      case 'tap': {
        if ('element' in a) {
          const node = findOne((await sim.describe(udid)).nodes, a.element);
          await sim.tap(udid, Math.round(node.frame.x + node.frame.width / 2), Math.round(node.frame.y + node.frame.height / 2));
        } else {
          const [x, y] = await this.toPoints(d, a.point);
          await sim.tap(udid, x, y);
        }
        return;
      }
      case 'longPress': {
        const [x, y] = await this.toPoints(d, a.point);
        await sim.tap(udid, x, y, (a.durationMs ?? 1000) / 1000);
        return;
      }
      case 'swipe':
        await sim.swipe(udid, await this.toPoints(d, a.from), await this.toPoints(d, a.to), (a.durationMs ?? 300) / 1000);
        return;
      case 'type':
        await sim.typeText(udid, a.text);
        return;
      case 'key':
        await sim.key(udid, a.key, a.modifiers);
        return;
      case 'button':
        await sim.button(udid, a.button);
        return;
      case 'waitFor': {
        const until = Date.now() + (a.timeoutMs ?? 5000);
        for (;;) {
          const isFound = findAll((await sim.describe(udid)).nodes, a.element).length > 0;
          if (isFound !== Boolean(a.gone)) {
            return;
          }
          if (Date.now() > until) {
            throw new OpError('WAIT_TIMEOUT', `${describeSelector(a.element)} ${a.gone ? 'is still on screen' : 'did not appear'} after ${a.timeoutMs ?? 5000} ms.`);
          }
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    }
  }

  private async install(udid: string, url: string, sha256: string): Promise<{ bundleId: string; name: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'devicepool-install-'));
    try {
      const archive = join(dir, 'archive');
      await download(this.resolve(url), sha256, archive);
      const out = join(dir, 'out');
      await run('mkdir', ['-p', out]);
      const { stdout: kind } = await run('file', ['-b', archive]);
      if (kind.startsWith('Zip')) {
        await run('ditto', ['-x', '-k', archive, out]);
      } else {
        await run('tar', ['-xf', archive, '-C', out]);
      }
      const app = await findApp(out);
      if (!app) {
        throw new OpError('NO_APP', 'The upload contains no .app bundle. Build for the simulator and zip the .app folder.');
      }
      const plist = join(app, 'Info.plist');
      const bundleId = (await run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', plist])).stdout.trim();
      const name = (await run('plutil', ['-extract', 'CFBundleName', 'raw', plist]).catch(() => ({ stdout: bundleId }))).stdout.trim();
      await sim.install(udid, app);
      return { bundleId, name };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** Where iOS puts the Open button of its one-line "Open in <app>?" alert, as a share of the screen. */
const OPEN_BUTTON: [number, number] = [0.685, 0.5425];

/** confirmOpenPrompt taps Open on iOS's "Open in <app>?" alert. Inside a VM the element tree cannot
 * be read while that alert is up, so a failed read is taken as the alert and its button is tapped
 * where iOS draws it. */
async function confirmOpenPrompt(udid: string): Promise<void> {
  await new Promise((r) => setTimeout(r, 1_500));
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), 5_000));
  const ui = await Promise.race([sim.describe(udid).catch(() => null), timeout]);
  const open = ui?.nodes.find((n) => n.label === 'Open' && /button/i.test(n.role));
  if (open) {
    await sim.tap(udid, open.frame.x + open.frame.width / 2, open.frame.y + open.frame.height / 2);
    return;
  }
  if (ui) {
    return;
  }
  // Taps are in points; iPhone screenshots are at 3x.
  const png = await sim.screenshot(udid).catch(() => null);
  if (png && png.length > 24) {
    await sim.tap(udid, (png.readUInt32BE(16) / 3) * OPEN_BUTTON[0], (png.readUInt32BE(20) / 3) * OPEN_BUTTON[1]);
  }
}

export async function maestro(device: string, archive: string, flows: string[], env: Record<string, string>): Promise<MaestroResult> {
  if (!flows.length || flows.some((f) => isAbsolute(f) || f.split(/[\\/]/).includes('..'))) {
    throw new OpError('BAD_FLOWS', 'Name one or more flows by their path inside the flows folder.');
  }
  const vars = Object.entries(env);
  if (vars.some(([k]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) {
    throw new OpError('BAD_ENV', 'Environment variable names are letters, digits and underscores.');
  }
  const dir = await mkdtemp(join(tmpdir(), 'devicepool-maestro-'));
  try {
    const root = join(dir, 'flows');
    await mkdir(root);
    await writeFile(join(dir, 'flows.tar'), Buffer.from(archive, 'base64'));
    await run('tar', ['-xf', join(dir, 'flows.tar'), '-C', root]);
    const report = join(dir, 'report.xml');
    const args = ['--no-ansi', '--device', device, 'test', ...flows.map((f) => join(root, f)), '--format', 'junit', '--output', report, '--test-output-dir', join(dir, 'debug'), '--flatten-debug-output'];
    for (const [k, v] of vars) {
      args.push('-e', `${k}=${v}`);
    }
    const started = Date.now();
    const out = await run('maestro', args, { maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 }).then(
      (r) => ({ ok: true, text: r.stdout + r.stderr }),
      (err: { stdout?: string; stderr?: string; code?: unknown }) => {
        if (err.code === 'ENOENT') {
          throw new OpError('MAESTRO_MISSING', 'Maestro is not installed on this Mac. Install it with: curl -fsSL "https://get.maestro.mobile.dev" | bash');
        }
        return { ok: false, text: (err.stdout ?? '') + (err.stderr ?? '') };
      },
    );
    const junit = await readFile(report, 'utf8').catch(() => '');
    return { passed: out.ok, junit, log: out.text.slice(-20_000), durationMs: Date.now() - started };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function download(url: string, sha256: string, path: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new OpError('DOWNLOAD_FAILED', `Could not download the build (HTTP ${res.status}).`);
  }
  const hash = createHash('sha256');
  await pipeline(
    Readable.fromWeb(res.body as WebReadableStream),
    async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(path),
  );
  if (hash.digest('hex') !== sha256) {
    throw new OpError('CHECKSUM_MISMATCH', 'The downloaded build does not match its checksum.');
  }
}

async function upload(part: 'video' | 'log' | 'screenshot', url: string, path: string): Promise<void> {
  const size = await stat(path).then((s) => s.size, () => null);
  if (size === null) {
    if (part === 'video') {
      throw new OpError('RECORDING_FAILED', 'The screen helper wrote no video.');
    }
    return;
  }
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    headers: { 'content-length': String(size) },
    body: Readable.toWeb(createReadStream(path)) as ReadableStream,
    duplex: 'half',
    signal: AbortSignal.timeout(120_000),
  };
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new OpError('UPLOAD_FAILED', `The broker refused the recording upload (${res.status}).`);
  }
}

async function findApp(dir: string, depth = 0): Promise<string | null> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '__MACOSX') {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.name.endsWith('.app')) {
      return full;
    }
    if (depth < 3) {
      const found = await findApp(full, depth + 1);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

export function findAll(nodes: UiNode[], s: ElementSelector): UiNode[] {
  return nodes.filter((n) => {
    if (n.role === 'application') {
      return false;
    }
    if (s.identifier !== undefined && n.identifier !== s.identifier) {
      return false;
    }
    if (s.role !== undefined && !n.role.includes(s.role.toLowerCase())) {
      return false;
    }
    if (s.label !== undefined) {
      const label = (n.label ?? '').toLowerCase();
      const want = s.label.toLowerCase();
      if (s.exact ? label !== want : !label.includes(want)) {
        return false;
      }
    }
    return true;
  });
}

export function findOne(nodes: UiNode[], s: ElementSelector): UiNode {
  const all = findAll(nodes, s);
  const exact = s.label ? all.filter((n) => (n.label ?? '').toLowerCase() === s.label?.toLowerCase()) : [];
  const pick = all.length === 1 ? all : exact.length === 1 ? exact : all;
  if (pick.length === 0) {
    throw new OpError('ELEMENT_NOT_FOUND', `No element on screen matches ${describeSelector(s)}.`);
  }
  if (pick.length > 1) {
    const names = pick.slice(0, 5).map((n) => `"${n.label ?? n.identifier ?? n.role}"`).join(', ');
    throw new OpError('ELEMENT_AMBIGUOUS', `${pick.length} elements match ${describeSelector(s)}: ${names}. Add a role or "exact": true.`);
  }
  const [node] = pick;
  if (!node) {
    throw new OpError('ELEMENT_NOT_FOUND', `No element on screen matches ${describeSelector(s)}.`);
  }
  return node;
}

function describeSelector(s: ElementSelector): string {
  return Object.entries(s)
    .filter(([k]) => k !== 'exact')
    .map(([k, v]) => `${k} "${v}"`)
    .join(', ');
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  return 0;
}
export { brokerAddress, join, type HostAgent, type JoinOptions } from './connect.ts';
export { LockHeldError } from './lock.ts';
export { AndroidAgent, type AndroidAgentOptions } from './android.ts';
