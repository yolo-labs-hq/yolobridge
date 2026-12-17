// Exercise the installed CLI entry point with two terminals sharing one home.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { saveAuth } from './config-store.js';

it('a second local agent gets its own attachment and exiting it preserves the first tile', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bridge-two-agents-'));
  const children: ChildProcess[] = [];
  const streams: string[] = [];
  const detached: string[] = [];
  const openStreams = new Map<string, ServerResponse>();
  let attaches = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const id = url.pathname.split('/').at(-1)!;
    const token = { scopedToken: 'test-only', scopedTokenExpiresAt: Date.now() + 3_600_000 };
    if (req.method === 'POST' && id === 'attach') {
      attaches++;
      res.end(JSON.stringify({ attachmentId: 'a' + attaches, tileId: 'tile-' + attaches, ...token }));
    } else if (id === 'refresh') {
      res.end(JSON.stringify(token));
    } else if (id === 'stream') {
      const attachment = url.searchParams.get('attachmentId')!;
      streams.push(attachment);
      openStreams.set(attachment, res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: connected\ndata: {}\n\n');
    } else if (req.method === 'DELETE') {
      detached.push(id);
      openStreams.get(id)?.end('event: detached\ndata: {}\n\n');
      res.end('{}');
    } else {
      res.writeHead(404).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = 'http://127.0.0.1:' + (server.address() as {port: number}).port;
  const env = { ...process.env, HOME: home, YOLOBRIDGE_LOCAL_SESSION: '', YOLOBRIDGE_API_URL: api, YOLOBRIDGE_MCP_URL: api, YOLOBRIDGE_AUTH_URL: api };
  saveAuth({ accessToken: 'test-login', tokenType: 'Bearer', expiresAtMs: Date.now() + 3_600_000 }, env);
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const control = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env });
  const attach = (agent: string) => {
    const child = spawn(process.execPath, [cli, 'attach', 'a'.repeat(24), '--agent', process.execPath, '--agent-id', agent,
      '--', '-e', 'setInterval(()=>{},1000)'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();
    return child;
  };
  const waitFor = async (ready: () => boolean) => {
    const end = Date.now() + 10000;
    while (!ready()) {
      assert.ok(Date.now() < end, 'timed out waiting for bridge');
      await delay(20);
    }
  };
  try {
    const first = attach('claude');
    await waitFor(() => streams.length === 1);
    const second = attach('codex');
    await waitFor(() => streams.length === 2);
    assert.deepEqual(streams, ['a1', 'a2']);
    const status = await control('status');
    assert.match(status.stdout, /tile=tile-1 /);
    assert.match(status.stdout, /tile=tile-2 /);
    await assert.rejects(control('detach'), /Choose an attachment/);
    assert.equal(detached.length, 0);

    // Even another copy of the SAME binary and registry id has a distinct
    // live tile. A standalone selector must target only that extra terminal.
    attach('claude');
    await waitFor(() => streams.length === 3);
    assert.equal(streams[2], 'a3');
    await control('--tile', 'tile-3', 'detach');
    assert.deepEqual(detached, ['a3']);
    second.stdin!.write('\x10\x11');
    await waitFor(() => detached.includes('a2'));
    assert.ok(!detached.includes('a1'));
    assert.equal(openStreams.get('a1')?.destroyed, false);

    // Abrupt exit leaves a renewable attachment. Its successor reclaims
    // that tile instead of creating a duplicate.
    const exited = once(first, 'exit');
    first.kill('SIGKILL');
    await exited;
    attach('claude');
    await waitFor(() => streams.length === 4);
    assert.equal(streams[3], 'a1');
    assert.equal(attaches, 3);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    for (const stream of openStreams.values()) stream.end();
    server.closeAllConnections();
    server.close();
    await Promise.all(children.map(child => child.exitCode === null && child.signalCode === null ? once(child, 'exit') : undefined));
    rmSync(home, { recursive: true, force: true });
  }
});
