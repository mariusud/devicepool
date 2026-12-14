import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import type { AgentMessage } from '@devicepool/protocol';
import { hostnameFor, hostOf, Tunnels } from './tunnels.ts';

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const address = s.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((r) => s.close(r));
  return port;
}

function response(sent: AgentMessage[]): Promise<AgentMessage> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const m = sent.find((x) => x.type === 'response');
      if (m) {
        clearInterval(timer);
        resolve(m);
      }
    }, 5);
  });
}

test('a requested extra port another lease holds is an error, not a silent random port', async () => {
  const port = await freePort();
  const sentA: AgentMessage[] = [];
  const sentB: AgentMessage[] = [];
  const a = new Tunnels((m) => sentA.push(m));
  const b = new Tunnels((m) => sentB.push(m));
  a.start(1, 'a', [port]);
  const first = await response(sentA);
  assert.equal(first.type === 'response' && first.ok, true);
  b.start(2, 'b', [port]);
  const second = await response(sentB);
  assert.ok(second.type === 'response' && !second.ok);
  assert.equal(second.error.code, 'TUNNEL_PORT_BUSY');
  assert.match(second.error.message, new RegExp(`Port ${port}`));
  assert.match(second.error.message, /--port/);
  a.stopAll();
  b.stopAll();
});

test('where the device has its own loopback, a busy extra port falls back to a random one', async () => {
  const port = await freePort();
  const sentA: AgentMessage[] = [];
  const sentB: AgentMessage[] = [];
  const a = new Tunnels((m) => sentA.push(m));
  const b = new Tunnels((m) => sentB.push(m), { shouldFallBack: true });
  a.start(1, 'a', [port]);
  await response(sentA);
  b.start(2, 'b', [port]);
  const second = await response(sentB);
  assert.ok(second.type === 'response' && second.ok);
  a.stopAll();
  b.stopAll();
});

test('the request head gives the host name without its port, once it is complete', () => {
  assert.equal(hostOf('GET / HTTP/1.1\r\nHost: dp-abc.local:8081\r\n'), undefined);
  assert.equal(hostOf('GET / HTTP/1.1\r\nhost:DP-ABC.local:8081\r\nAccept: */*\r\n\r\n'), 'dp-abc.local');
  assert.equal(hostOf('GET / HTTP/1.1\r\nAccept: */*\r\n\r\n'), null);
  assert.equal(hostnameFor('3F2A-..x'), 'dp-3f2a-x.local');
});

function readUntil(sent: AgentMessage[], isWanted: (m: AgentMessage) => boolean): Promise<AgentMessage> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const m = sent.find(isWanted);
      if (m) {
        clearInterval(timer);
        resolve(m);
      }
    }, 5);
  });
}

test('the shared port routes each connection to the lease its Host header names, and only while it has a tunnel', async () => {
  const port = await freePort();
  const sent: AgentMessage[] = [];
  const registered: string[] = [];
  const tunnels = new Tunnels((m) => sent.push(m), {
    shared: {
      port,
      register: async (hostname) => {
        registered.push(hostname);
        return () => registered.splice(registered.indexOf(hostname), 1);
      },
    },
  });
  tunnels.start(1, 'lease-a', []);
  const ready = await response(sent);
  assert.ok(ready.type === 'response' && ready.ok);
  assert.deepEqual({ ...(ready.result as object), port: 0 }, { port: 0, ports: {}, hostname: 'dp-lease-a.local', url: `http://dp-lease-a.local:${port}` });
  assert.deepEqual(registered, ['dp-lease-a.local']);

  const app = connect(port, '127.0.0.1');
  app.write('GET /status HTTP/1.1\r\nHost: dp-lease-a.local:');
  app.write(`${port}\r\n\r\n`);
  const open = await readUntil(sent, (m) => m.type === 'tunnel.open');
  assert.ok(open.type === 'tunnel.open' && open.leaseId === 'lease-a' && open.port === undefined);
  const data = await readUntil(sent, (m) => m.type === 'tunnel.data');
  assert.ok(data.type === 'tunnel.data');
  assert.match(Buffer.from(data.data).toString(), /^GET \/status HTTP\/1\.1\r\nHost: dp-lease-a\.local:\d+\r\n\r\n$/);
  tunnels.data('lease-a', open.conn, Buffer.from('HTTP/1.1 200 OK\r\n\r\n'));
  const reply = await new Promise<string>((resolve) => app.once('data', (d) => resolve(d.toString())));
  assert.match(reply, /200 OK/);
  app.destroy();

  const stranger = connect(port, '127.0.0.1');
  stranger.write('GET / HTTP/1.1\r\nHost: dp-other.local\r\n\r\n');
  const refused = await new Promise<string>((resolve) => stranger.once('data', (d) => resolve(d.toString())));
  assert.match(refused, /^HTTP\/1\.1 404[\s\S]*dp-other\.local/);

  tunnels.stop('lease-a');
  assert.deepEqual(registered, []);
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(new Promise((resolve, reject) => connect(port, '127.0.0.1').once('connect', resolve).once('error', reject)));
});

test('the shared port is left alone when something already answers there, such as a local Metro', async () => {
  const metro = createServer((s) => s.end());
  await new Promise<void>((r) => metro.listen(0, r));
  const address = metro.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const sent: AgentMessage[] = [];
  const tunnels = new Tunnels((m) => sent.push(m), { shared: { port, register: async () => () => {} } });
  tunnels.start(1, 'lease-a', []);
  const ready = await response(sent);
  assert.ok(ready.type === 'response' && ready.ok);
  assert.equal((ready.result as { hostname?: string }).hostname, undefined);
  tunnels.stopAll();
  metro.close();
});
