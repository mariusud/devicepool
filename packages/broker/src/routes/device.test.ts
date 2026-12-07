import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION, type BrokerMessage, type Op } from '@devicepool/protocol';
import * as auth from '../auth.ts';
import { startBroker, type Broker } from '../index.ts';
import { checkoutOp, execOp, isOrientation, pageQuery } from './device.ts';

function fakeAgent(broker: Broker): Op[] {
  const ops: Op[] = [];
  const handlers = broker.attach({
    send: (m: BrokerMessage) =>
      queueMicrotask(() => {
        if (m.type === 'lease.prepare') {
          handlers.message({ type: 'response', id: m.id, ok: true });
        } else if (m.type === 'op') {
          ops.push(m.body);
          if (m.body.op === 'orientation' || m.body.op === 'gesture') {
            handlers.message({ type: 'response', id: m.id, ok: false, error: { code: 'UNSUPPORTED', message: 'Rotating an iOS simulator is not supported.' } });
          } else {
            handlers.message({ type: 'response', id: m.id, ok: true, result: { items: [{ seq: 1, text: 'hi' }], next: 1, dropped: false, op: m.body.op } });
          }
        }
      }),
    close: () => {},
  });
  handlers.message({
    type: 'hello',
    protocol: PROTOCOL_VERSION,
    hostName: 'fake-mac',
    versions: {},
    memoryBytes: 0,
    offers: [{ model: 'iPhone 17', os: '26.5' }],
    devices: [{ deviceId: 'dev-1', model: 'iPhone 17', os: '26.5', state: 'ready' }],
    leases: [],
  });
  return ops;
}

test('pageQuery reads bundleId, since and limit and refuses junk', () => {
  assert.deepEqual(pageQuery(new URLSearchParams('bundleId=com.example&since=12&limit=50')), { bundleId: 'com.example', since: 12, limit: 50 });
  assert.deepEqual(pageQuery(new URLSearchParams('')), {});
  assert.throws(() => pageQuery(new URLSearchParams('since=-1')), /whole number/);
  assert.throws(() => pageQuery(new URLSearchParams('limit=abc')), /whole number/);
  assert.ok(isOrientation('landscapeLeft'));
  assert.ok(!isOrientation('sideways'));
});

test('device tool routes and MCP tools reach the agent as ops, and UNSUPPORTED comes back as is', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const dir = await mkdtemp(join(tmpdir(), 'devicepool-devicetools-test-'));
  const broker = await startBroker({ dataDir: dir, port: 0, host: '127.0.0.1' });
  const client = new Client({ name: 'test', version: '0' });
  try {
    const ops = fakeAgent(broker);
    const account = auth.createAccount(broker.db, 'dev', 'member');
    const token = auth.mintToken(broker.db, 'member', { accountId: account.id });
    const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: { error?: { code: string } } & Record<string, unknown> }> => {
      const res = await fetch(`${broker.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: await res.json() };
    };
    const lease = await call('POST', '/v1/leases?wait=5', {});
    const id = String(lease.json.id);
    assert.equal(lease.json.state, 'active');

    assert.equal((await call('GET', `/v1/leases/${id}/log?bundleId=com.example&since=3`)).json.op, 'appLog');
    assert.deepEqual(ops.at(-1), { op: 'appLog', bundleId: 'com.example', since: 3 });
    assert.equal((await call('POST', `/v1/leases/${id}/js`, { expression: '1 + 1' })).status, 200);
    assert.deepEqual(ops.at(-1), { op: 'jsEvaluate', expression: '1 + 1' });
    assert.equal((await call('POST', `/v1/leases/${id}/js`, {})).json.error?.code, 'BAD_EXPRESSION');
    assert.equal((await call('GET', `/v1/leases/${id}/js/console?limit=10`)).json.op, 'jsConsole');
    assert.equal((await call('GET', `/v1/leases/${id}/network`)).json.op, 'network');
    assert.equal((await call('POST', `/v1/leases/${id}/orientation`, { orientation: 'up' })).json.error?.code, 'BAD_ORIENTATION');
    const rotated = await call('POST', `/v1/leases/${id}/orientation`, { orientation: 'landscapeLeft' });
    assert.equal(rotated.status, 422);
    assert.equal(rotated.json.error?.code, 'UNSUPPORTED');
    const pinch = await call('POST', `/v1/leases/${id}/gestures`, { gesture: 'pinch', center: [0.5, 0.5], scale: 2 });
    assert.equal(pinch.json.error?.code, 'UNSUPPORTED');
    assert.deepEqual(ops.at(-1), { op: 'gesture', gesture: 'pinch', center: [0.5, 0.5], scale: 2 });

    await client.connect(new StreamableHTTPClientTransport(new URL(`${broker.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ['app_log', 'js_evaluate', 'js_console', 'network_requests', 'set_orientation']) {
      assert.ok(names.includes(name), name);
    }
    const r = await client.callTool({ name: 'js_evaluate', arguments: { expression: 'globalThis.x' } });
    assert.ok(!r.isError);
    assert.deepEqual(ops.at(-1), { op: 'jsEvaluate', expression: 'globalThis.x' });
    const log = await client.callTool({ name: 'app_log', arguments: { since: 5 } });
    assert.ok(!log.isError);
    assert.deepEqual(ops.at(-1), { op: 'appLog', since: 5 });
    const rot = await client.callTool({ name: 'set_orientation', arguments: { orientation: 'portrait' } });
    assert.ok(rot.isError);
  } finally {
    await client.close();
    await broker.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('checkout and exec bodies are checked before they reach a Mac', () => {
  assert.deepEqual(checkoutOp({ pr: 1234 }), { op: 'checkout', pr: 1234 });
  assert.deepEqual(checkoutOp({ ref: 'refs/heads/feature/login' }), { op: 'checkout', ref: 'refs/heads/feature/login' });
  for (const bad of [{}, { pr: 1, ref: 'main' }, { pr: 0 }, { pr: 1.5 }, { pr: '12' }, { ref: '--upload-pack=evil' }, { ref: 'a..b' }, { ref: '' }, { ref: 'main branch' }]) {
    assert.throws(() => checkoutOp(bad), /pr|ref/, JSON.stringify(bad));
  }
  assert.deepEqual(execOp({ command: 'pnpm test' }), { op: 'exec', command: 'pnpm test' });
  assert.deepEqual(execOp({ command: 'ls', timeoutS: 1800 }), { op: 'exec', command: 'ls', timeoutS: 1800 });
  assert.throws(() => execOp({}), /command/);
  assert.throws(() => execOp({ command: '  ' }), /command/);
  assert.throws(() => execOp({ command: 'ls', timeoutS: 1801 }), /timeoutS/);
  assert.throws(() => execOp({ command: 'ls', timeoutS: 0 }), /timeoutS/);
});

test('a workspace lease gets the workspace device, a plain lease never does, and only workspace leases check out and run commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devicepool-workspace-test-'));
  const broker = await startBroker({ dataDir: dir, port: 0, host: '127.0.0.1' });
  try {
    const ops: { deviceId: string; body: Op }[] = [];
    const prepared = new Map<string, string>();
    const handlers = broker.attach({
      send: (m: BrokerMessage) =>
        queueMicrotask(() => {
          if (m.type === 'lease.prepare') {
            prepared.set(m.leaseId, m.deviceId);
            handlers.message({ type: 'response', id: m.id, ok: true });
          } else if (m.type === 'op') {
            ops.push({ deviceId: prepared.get(m.leaseId) ?? '', body: m.body });
            const result = m.body.op === 'checkout' ? { ref: 'pull/7/head', sha: 'abc', rebuilt: false, ms: 5 } : { exitCode: 0, output: 'ok' };
            handlers.message({ type: 'response', id: m.id, ok: true, result });
          }
        }),
      close: () => {},
    });
    handlers.message({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      hostName: 'workspace-vm',
      versions: {},
      memoryBytes: 0,
      offers: [{ model: 'iPhone 17', os: '26.5' }, { model: 'iPhone 17', os: '26.5', workspace: 'bison' }],
      devices: [
        { deviceId: 'dev-ws', model: 'iPhone 17', os: '26.5', state: 'ready', workspace: 'bison' },
        { deviceId: 'dev-plain', model: 'iPhone 17', os: '26.5', state: 'ready' },
      ],
      leases: [],
    });
    const account = auth.createAccount(broker.db, 'dev', 'member');
    const token = auth.mintToken(broker.db, 'member', { accountId: account.id });
    const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: { error?: { code: string } } & Record<string, unknown> }> => {
      const res = await fetch(`${broker.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: await res.json() };
    };

    assert.equal((await call('POST', '/v1/leases', { class: { workspace: '../bison' } })).json.error?.code, 'BAD_WORKSPACE');
    assert.equal((await call('POST', '/v1/leases', { class: { workspace: 'frode' } })).json.error?.code, 'NO_MATCHING_DEVICE');

    const plain = await call('POST', '/v1/leases?wait=5', {});
    assert.equal(plain.json.state, 'active');
    const plainId = String(plain.json.id);
    assert.equal(prepared.get(plainId), 'dev-plain');
    const refused = await call('POST', `/v1/leases/${plainId}/exec`, { command: 'ls' });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error?.code, 'NOT_A_WORKSPACE');
    assert.equal((await call('POST', `/v1/leases/${plainId}/checkout`, { pr: 7 })).json.error?.code, 'NOT_A_WORKSPACE');

    const ws = await call('POST', '/v1/leases?wait=5', { class: { workspace: 'bison' } });
    assert.equal(ws.json.state, 'active');
    const wsId = String(ws.json.id);
    assert.equal(prepared.get(wsId), 'dev-ws');
    assert.equal((await call('POST', `/v1/leases/${wsId}/checkout`, { pr: 7, ref: 'main' })).json.error?.code, 'BAD_CHECKOUT');
    const checkout = await call('POST', `/v1/leases/${wsId}/checkout`, { pr: 7 });
    assert.equal(checkout.status, 200);
    assert.deepEqual(checkout.json, { ref: 'pull/7/head', sha: 'abc', rebuilt: false, ms: 5 });
    const exec = await call('POST', `/v1/leases/${wsId}/exec`, { command: 'git status', timeoutS: 60 });
    assert.deepEqual(exec.json, { exitCode: 0, output: 'ok' });
    assert.deepEqual(ops, [
      { deviceId: 'dev-ws', body: { op: 'checkout', pr: 7 } },
      { deviceId: 'dev-ws', body: { op: 'exec', command: 'git status', timeoutS: 60 } },
    ]);
  } finally {
    await broker.close();
    await rm(dir, { recursive: true, force: true });
  }
});
