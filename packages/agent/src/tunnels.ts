import { spawn } from 'node:child_process';
import { connect, createServer, type Server, type Socket } from 'node:net';
import type { AgentMessage } from '@devicepool/protocol';

/** The port Metro runs on by default. The shared listener takes it so Metro can start before a lease. */
export const METRO_PORT = 8081;
const MAX_HEAD = 16 * 1024;

class TunnelError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Tunnel = { servers: Server[]; port: number; ports: Record<string, number>; sockets: Map<number, Socket>; next: number; hostname?: string; unregister?: () => void };

/** Makes `hostname` resolve to loopback on this Mac only, until the returned function is called. */
export type Register = (hostname: string, port: number) => Promise<() => void>;

type SharedOptions = { port: number; register: Register };

export function hostnameFor(leaseId: string): string {
  return `dp-${leaseId.toLowerCase().replace(/[^a-z0-9-]/g, '')}.local`;
}

/** The host name in an HTTP request head, without its port; undefined until the head is complete. */
export function hostOf(head: string): string | null | undefined {
  const end = head.indexOf('\r\n\r\n');
  if (end === -1) {
    return undefined;
  }
  const match = /\r\nhost:[ \t]*([^\r\n]*)/i.exec(head.slice(0, end));
  return match?.[1] ? match[1].trim().replace(/:\d+$/, '').toLowerCase() : null;
}

export class Tunnels {
  private tunnels = new Map<string, Tunnel>();
  private send: (m: AgentMessage) => void;

  private shouldFallBack: boolean;
  private sharedOptions: SharedOptions | undefined;
  private shared: Promise<Server[] | null> | null = null;
  private byHostname = new Map<string, string>();

  /**
   * `shared` turns on one listener for every lease on the shared port (Metro's 8081), routed by the
   * Host header, so an app can open `http://dp-<lease>.local:8081` and Metro can run on 8081 with no
   * proxy URL. A `.local` name, since App Transport Security lets an Expo dev client load plain HTTP
   * from `.local` but not from `*.localhost`.
   */
  constructor(send: (m: AgentMessage) => void, options: { shouldFallBack?: boolean; shared?: SharedOptions } = {}) {
    this.send = send;
    this.shouldFallBack = options.shouldFallBack ?? false;
    this.sharedOptions = options.shared;
  }

  port(leaseId: string): number | undefined {
    return this.tunnels.get(leaseId)?.port;
  }

  start(id: number, leaseId: string, ports: number[] = [], onOpen?: (port: number, extra: Record<string, number>) => Promise<void>): void {
    const existing = this.tunnels.get(leaseId);
    if (existing) {
      this.send({ type: 'response', id, ok: true, result: this.result(existing) });
      return;
    }
    const t: Tunnel = { servers: [], port: 0, ports: {}, sockets: new Map(), next: 1 };
    const servers = t.servers;
    const listen = (target: number | undefined, wanted: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const server = createServer((socket) => this.attach(leaseId, t, socket, target));
        servers.push(server);
        const bound = (): void => {
          const address = server.address();
          resolve(typeof address === 'object' && address ? address.port : 0);
        };
        server.once('error', (err: NodeJS.ErrnoException) => {
          if (err.code === 'EADDRINUSE' && wanted !== 0) {
            if (this.shouldFallBack) {
              server.listen(0, '127.0.0.1', bound);
              return;
            }
            reject(new TunnelError('TUNNEL_PORT_BUSY', `Port ${wanted} is held by another lease or program on this Mac. Use another port with --port, or wait.`));
            return;
          }
          reject(err);
        });
        server.listen(wanted, '127.0.0.1', bound);
      });
    void (async () => {
      const port = await listen(undefined, 0);
      const extra: Record<string, number> = {};
      for (const p of ports) {
        extra[String(p)] = await listen(p, p);
      }
      await (onOpen?.(port, extra) ?? Promise.resolve());
      t.port = port;
      t.ports = extra;
      const shared = this.sharedOptions;
      if (shared) {
        // Taken before the listener opens, so a tunnel stopping meanwhile does not close it.
        const hostname = hostnameFor(leaseId);
        this.byHostname.set(hostname, leaseId);
        if (await this.openShared()) {
          t.hostname = hostname;
          t.unregister = await shared.register(hostname, shared.port);
        } else {
          this.byHostname.delete(hostname);
        }
      }
      this.tunnels.set(leaseId, t);
      this.send({ type: 'response', id, ok: true, result: this.result(t) });
    })().catch((err: Error) => {
      for (const server of servers) {
        server.close();
      }
      this.byHostname.delete(hostnameFor(leaseId));
      this.closeSharedIfIdle();
      this.send({ type: 'response', id, ok: false, error: { code: err instanceof TunnelError ? err.code : 'TUNNEL_FAILED', message: err.message } });
    });
  }

  private result(t: Tunnel): { port: number; ports: Record<string, number>; hostname?: string; url?: string } {
    if (!t.hostname || !this.sharedOptions) {
      return { port: t.port, ports: t.ports };
    }
    return { port: t.port, ports: t.ports, hostname: t.hostname, url: `http://${t.hostname}:${this.sharedOptions.port}` };
  }

  private attach(leaseId: string, t: Tunnel, socket: Socket, target: number | undefined, head?: Buffer): void {
    const conn = t.next++;
    t.sockets.set(conn, socket);
    this.send(target === undefined ? { type: 'tunnel.open', leaseId, conn } : { type: 'tunnel.open', leaseId, conn, port: target });
    if (head) {
      this.send({ type: 'tunnel.data', leaseId, conn, data: head });
    }
    socket.on('data', (data) => this.send({ type: 'tunnel.data', leaseId, conn, data }));
    socket.on('error', () => {});
    socket.on('close', () => {
      if (t.sockets.delete(conn)) {
        this.send({ type: 'tunnel.close', leaseId, conn });
      }
    });
  }

  /** Reads the request head, then hands the connection to the lease its Host header names. */
  private route(socket: Socket): void {
    let head = Buffer.alloc(0);
    socket.on('error', () => {});
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const host = hostOf(head.toString('latin1'));
      if (host === undefined && head.length < MAX_HEAD) {
        return;
      }
      socket.off('data', onData);
      socket.pause();
      const leaseId = host ? this.byHostname.get(host) : undefined;
      const t = leaseId ? this.tunnels.get(leaseId) : undefined;
      if (!leaseId || !t) {
        const body = `No Devicepool tunnel is open for ${host ?? 'this request'}. Open the app at the URL in the tunnel's ready message.\n`;
        socket.end(`HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        return;
      }
      this.attach(leaseId, t, socket, undefined, head);
      socket.resume();
    };
    socket.on('data', onData);
  }

  /** Listens on the shared port on both loopbacks, unless something already answers there. */
  private openShared(): Promise<boolean> {
    const options = this.sharedOptions;
    if (!options) {
      return Promise.resolve(false);
    }
    this.shared ??= (async () => {
      // macOS lets a listener on 127.0.0.1 take local traffic from a Metro on *:8081, so look first.
      const isTaken = await Promise.all(['127.0.0.1', '::1'].map((host) => answers(host, options.port)));
      if (isTaken.some(Boolean)) {
        return null;
      }
      const servers: Server[] = [];
      try {
        for (const host of ['127.0.0.1', '::1']) {
          const server = createServer((socket) => this.route(socket));
          servers.push(server);
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(options.port, host, resolve);
          });
        }
        return servers;
      } catch {
        for (const server of servers) {
          server.close();
        }
        return null;
      }
    })();
    const pending = this.shared;
    return pending.then((servers) => {
      if (!servers && this.shared === pending) {
        // Try again on the next tunnel: whatever held the port may be gone.
        this.shared = null;
      }
      return servers !== null;
    });
  }

  private closeSharedIfIdle(): void {
    if (this.byHostname.size > 0 || !this.shared) {
      return;
    }
    const pending = this.shared;
    this.shared = null;
    void pending.then((servers) => {
      for (const server of servers ?? []) {
        server.close();
      }
    });
  }

  data(leaseId: string, conn: number, data: Uint8Array): void {
    this.tunnels.get(leaseId)?.sockets.get(conn)?.write(data);
  }

  close(leaseId: string, conn: number): void {
    this.tunnels.get(leaseId)?.sockets.get(conn)?.destroy();
  }

  stop(leaseId: string): void {
    const t = this.tunnels.get(leaseId);
    if (!t) {
      return;
    }
    this.tunnels.delete(leaseId);
    if (t.hostname) {
      this.byHostname.delete(t.hostname);
      t.unregister?.();
    }
    this.closeSharedIfIdle();
    for (const server of t.servers) {
      server.close();
    }
    for (const socket of t.sockets.values()) {
      socket.destroy();
    }
    t.sockets.clear();
  }

  stopAll(): void {
    for (const leaseId of [...this.tunnels.keys()]) {
      this.stop(leaseId);
    }
  }
}

function answers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 500 });
    const done = (isOpen: boolean): void => {
      socket.destroy();
      resolve(isOpen);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

/**
 * Registers `hostname` as 127.0.0.1 and ::1 with mDNSResponder on this Mac only (`dns-sd -lo`), so
 * the simulators resolve it at once and nothing is announced on the network. Both address families,
 * or every lookup waits seconds for the missing one.
 */
export const registerWithDnsSd: Register = async (hostname, port) => {
  const children = ['127.0.0.1', '::1'].map((ip) =>
    spawn('dns-sd', ['-lo', '-P', `${hostname} ${ip}`, '_devicepool._tcp', 'local', String(port), hostname, ip], { stdio: ['ignore', 'pipe', 'ignore'] }),
  );
  const stop = (): void => {
    for (const child of children) {
      child.kill();
    }
  };
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          let out = '';
          child.stdout?.on('data', (d: Buffer) => {
            out += d.toString();
            if (out.includes(`record ${hostname}: Name now registered`)) {
              clearTimeout(timer);
              resolve();
            }
          });
          child.once('error', () => {
            clearTimeout(timer);
            resolve();
          });
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        }),
    ),
  );
  return stop;
};
