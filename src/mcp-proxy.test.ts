/**
 * Unit tests for mcp-proxy.ts. The local HTTP server itself is exercised
 * for real (real loopback `fetch` calls to `127.0.0.1:<port>`, matching
 * this package's house rigor for anything that "looks tested" while being
 * untested at the mock boundary — see local-agent.test.ts's real
 * node-pty/bash test for the same principle) — only the upstream mint
 * endpoint and the "real" yolo-studio-mcp upstream are faked, via the
 * injected `fetchImpl`.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { startMcpProxy, mergeLocalWithRemoteFailure, selectMintableScopes, SECRET_HEADER, type McpProxyHandle } from './mcp-proxy.js';

const ORIGINAL_MCP_URL = process.env.YOLOBRIDGE_MCP_URL;
const FAKE_UPSTREAM = 'http://fake-upstream.test';

// A representative slice of the real universe GET /v1/mcp/scopes returns —
// doesn't need to be exhaustive, just needs more than one scope so tests can
// tell "the full list was requested" apart from "a hardcoded subset was".
const ALL_SCOPES = [
  'studio.list_tiles',
  'studio.get_workspace_context',
  'studio.send_to_tile',
  'studio.read_tile_output',
  'studio.remove_tile',
  'studio.create_agent_tile',
];

let handle: McpProxyHandle | undefined;

/** Every real loopback call in this file must present the per-attach
 *  secret (Codex review, 2026-08-24, round 10) or the proxy 401s before
 *  ever reaching `handleRequest` -- see the "Require authentication..."
 *  tests below for coverage of THAT gate itself. */
function authedHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { [SECRET_HEADER]: handle!.secret, ...extra };
}

afterEach(async () => {
  if (handle) await handle.stop();
  handle = undefined;
  if (ORIGINAL_MCP_URL === undefined) delete process.env.YOLOBRIDGE_MCP_URL;
  else process.env.YOLOBRIDGE_MCP_URL = ORIGINAL_MCP_URL;
});

function futureIso(secondsFromNow: number): string {
  return new Date(Date.now() + secondsFromNow * 1000).toISOString();
}

function scopesResponse(scopes: string[] = ALL_SCOPES): Response {
  return new Response(JSON.stringify({ scopes }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function mintResponse(token: string, expiresInSec = 60): Response {
  return new Response(JSON.stringify({
    token,
    expiresAt: futureIso(expiresInSec),
    jti: 'jti-1',
    claims: { workspaceId: 'w1', userId: 'u1', agentId: 'claude', scopes: ALL_SCOPES },
  }), { status: 201, headers: { 'Content-Type': 'application/json' } });
}

/** A fetchImpl that answers /v1/mcp/scopes and /v1/mcp/tokens and routes
 *  anything else to the caller's own upstream handler. */
function makeFetch(opts: {
  mintCalls?: any[];
  scopesCallCount?: { n: number };
  mintToken?: (req: any) => Response;
  upstream?: (init: any) => Response;
}) {
  return (async (url: any, init?: any) => {
    const u = String(url);
    if (u.endsWith('/v1/mcp/scopes')) {
      if (opts.scopesCallCount) opts.scopesCallCount.n++;
      return scopesResponse();
    }
    if (u.endsWith('/v1/mcp/tokens')) {
      const req = JSON.parse(init.body);
      opts.mintCalls?.push(req);
      return opts.mintToken ? opts.mintToken(req) : mintResponse('tok-1');
    }
    if (u === `${FAKE_UPSTREAM}/mcp`) {
      return opts.upstream
        ? opts.upstream(init)
        : new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
    }
    throw new Error(`unexpected fetch: ${u}`);
  }) as any;
}

describe('startMcpProxy', () => {
  it('binds to 127.0.0.1 only, discovers the full scope universe, mints workspace-wide (no tileIds), and injects the token into a forwarded tools/call', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const mintCalls: any[] = [];
    const forwardCalls: any[] = [];
    const fetchImpl = makeFetch({
      mintCalls,
      upstream: (init) => {
        forwardCalls.push({ headers: init.headers, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com',
      getAccessToken: () => 'account-tok',
      workspaceId: 'w1',
      agentId: 'claude',
      fetchImpl,
      log: () => {},
    });
    assert.ok(handle, 'proxy should start on a successful mint');
    assert.match(handle!.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    assert.equal(mintCalls.length, 1);
    assert.deepEqual(mintCalls[0].scopes, ALL_SCOPES, 'requests the full discovered scope universe, not a hardcoded subset');
    assert.equal('tileIds' in mintCalls[0], false, 'workspace-wide grant -- no tileIds restriction, first-class-tile parity');
    assert.equal(mintCalls[0].workspaceId, 'w1');
    assert.equal(mintCalls[0].agentId, 'claude');
    assert.equal('callerTileId' in mintCalls[0], false, 'no self-identity claim unless the caller supplies one');

    // A real loopback call to the local proxy.
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { jsonrpc: '2.0', id: 1, result: { ok: true } });

    assert.equal(forwardCalls.length, 1);
    assert.equal(forwardCalls[0].body.params.arguments._delegatedToken, 'tok-1');
  });

  it('awaits an ASYNC account-token getter on every mint, so a renewed token is what reaches the mint endpoint', async () => {
    // The daemon passes `getFreshAccessToken`, which may rotate the account
    // token before resolving. A proxy that stringified the promise, or read the
    // token before the renewal settled, would mint with the expired one.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const mintAuths: string[] = [];
    const baseFetch = makeFetch({ mintToken: () => mintResponse(`tok-${mintAuths.length}`, 1) });
    const fetchImpl = (async (url: any, init?: any) => {
      if (String(url).endsWith('/v1/mcp/tokens')) mintAuths.push(String(init?.headers?.Authorization));
      return baseFetch(url, init);
    }) as any;
    let account = 'account-tok-1';
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com',
      getAccessToken: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return account;
      },
      workspaceId: 'w1',
      agentId: 'claude',
      fetchImpl,
      log: () => {},
    });
    assert.ok(handle);
    account = 'account-tok-2';
    // The startup token expires within the refresh buffer, so this call re-mints.
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(mintAuths, ['Bearer account-tok-1', 'Bearer account-tok-2']);
  });

  it('the startup timeout also bounds a HUNG account-token renewal, so the agent is not held up', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const started = Date.now();
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com',
      getAccessToken: () => new Promise<string>(() => {}), // auth-service went quiet
      workspaceId: 'w1',
      agentId: 'claude',
      fetchImpl: makeFetch({}),
      log: () => {},
      mintTimeoutMs: 50,
    });
    assert.ok(handle, 'a timed-out renewal is transient: the proxy starts and mints on a later call');
    assert.ok(Date.now() - started < 2000, 'returned on the startup timeout, not on the hung renewal');
  });

  it('does not inject a token into a non-tools/call request (e.g. initialize)', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardedBody: any;
    const fetchImpl = makeFetch({
      upstream: (init) => {
        forwardedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(forwardedBody._delegatedToken, undefined);
    assert.equal(forwardedBody.params._delegatedToken, undefined);
  });

  it('mints the attached tileId as the callerTileId self-identity claim (so the spawned agent can tell which list_tiles row is itself)', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const mintCalls: any[] = [];
    const fetchImpl = makeFetch({
      mintCalls,
      upstream: () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com',
      getAccessToken: () => 'at',
      workspaceId: 'w1',
      agentId: 'claude',
      callerTileId: 'yolobridge-1787680593278-ajmi',
      fetchImpl,
      log: () => {},
    });

    assert.equal(mintCalls.length, 1);
    assert.equal(mintCalls[0].callerTileId, 'yolobridge-1787680593278-ajmi');
    // Self-identity is not a restriction: the grant stays workspace-wide
    // (first-class-tile parity, this file's header).
    assert.equal('tileIds' in mintCalls[0], false);
  });

  it("injects the token into a tools/call that omits params.arguments entirely (a zero-input tool -- Codex review, 2026-08-24, round 4)", async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardedBody: any;
    const fetchImpl = makeFetch({
      upstream: (init) => {
        forwardedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles' } }),
    });
    assert.equal(forwardedBody.params.arguments?._delegatedToken, 'tok-1');
  });

  it('force-refreshes and retries once on a 401 from upstream', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse(`tok-${mintCount}`); },
      upstream: (init) => {
        forwardCount++;
        const body = JSON.parse(init.body);
        if (body.params.arguments._delegatedToken === 'tok-1') {
          return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { usedToken: body.params.arguments._delegatedToken } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.result.usedToken, 'tok-2');
    assert.equal(mintCount, 2, 'initial mint + one force-refresh');
    assert.equal(forwardCount, 2, 'initial forward (401) + one retry');
  });

  it('force-refreshes and retries on an in-band UNAUTHORIZED tool result (HTTP 200, not 401) -- the real shape this upstream actually uses', async () => {
    // Regression guard for a real bug found live (2026-08-24): a thrown
    // McpToolError('Invalid delegated token', 'UNAUTHORIZED') comes back as
    // a normal 200 JSON-RPC result with the error embedded in
    // result.content[0].text -- confirmed empirically against the real
    // upstream with curl before this fix (see isUnauthorizedToolResult's
    // doc comment). The 401-based test above covers a status code that has
    // never actually been observed from this upstream in practice; this one
    // covers the shape that actually fires.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse(`tok-${mintCount}`); },
      upstream: (init) => {
        forwardCount++;
        const body = JSON.parse(init.body);
        if (body.params.arguments._delegatedToken === 'tok-1') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid delegated token', code: 'UNAUTHORIZED' }) }] },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { usedToken: body.params.arguments._delegatedToken } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.result.usedToken, 'tok-2');
    assert.equal(mintCount, 2, 'initial mint + one force-refresh');
    assert.equal(forwardCount, 2, 'initial forward (in-band UNAUTHORIZED) + one retry');
  });

  it('force-refreshes and retries on an in-band UNAUTHORIZED result inside a JSON-RPC BATCH response (Codex review, 2026-08-24, round 16)', async () => {
    // injectToken already handles a batched REQUEST (Array.isArray(parsed))
    // -- a batched RESPONSE is equally real coming back. The body here is a
    // JSON ARRAY of one or more responses, so `parsed?.result` (the
    // single-object shape the original check assumed) is undefined and the
    // in-band UNAUTHORIZED was invisible until this fix.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse(`tok-${mintCount}`); },
      upstream: (init) => {
        forwardCount++;
        const bodyArr = JSON.parse(init.body);
        const usedToken = bodyArr[0].params.arguments._delegatedToken;
        if (usedToken === 'tok-1') {
          return new Response(JSON.stringify([
            { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid delegated token', code: 'UNAUTHORIZED' }) }] } },
          ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify([
          { jsonrpc: '2.0', id: 1, result: { usedToken } },
        ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }]),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body[0].result.usedToken, 'tok-2');
    assert.equal(mintCount, 2, 'initial mint + one force-refresh');
    assert.equal(forwardCount, 2, 'initial forward (in-band UNAUTHORIZED in a batch) + one retry');
  });

  it('retries ONLY the unauthorized element of a mixed-result BATCH, never replaying an already-successful mutating call (Codex review, 2026-08-24, round 20)', async () => {
    // The previous fix (round 16, the test above) made the force-refresh
    // FIRE for a batch -- but it still resent the WHOLE original batch,
    // including any element that already succeeded. Many MCP tools are not
    // idempotent, so a mutating call earlier in the batch (id 1 here) would
    // execute a SECOND time purely because a LATER element (id 2) happened
    // to hit an expired token. This proves id 1 is never resent to the
    // upstream at all -- `mutateCount` would be 2 if it were.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    let mutateCount = 0;
    const forwardedIds: number[][] = [];
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse(`tok-${mintCount}`); },
      upstream: (init) => {
        forwardCount++;
        const bodyArr = JSON.parse(init.body);
        forwardedIds.push(bodyArr.map((m: any) => m.id));
        const responses = bodyArr.map((msg: any) => {
          const usedToken = msg.params.arguments._delegatedToken;
          if (msg.id === 1) {
            mutateCount++;
            return { jsonrpc: '2.0', id: 1, result: { mutated: mutateCount, usedToken } };
          }
          if (usedToken === 'tok-1') {
            return { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid delegated token', code: 'UNAUTHORIZED' }) }] } };
          }
          return { jsonrpc: '2.0', id: 2, result: { usedToken } };
        });
        return new Response(JSON.stringify(responses), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_tile_status', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } },
      ]),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any[];
    assert.equal(mintCount, 2, 'initial mint + one force-refresh');
    assert.equal(forwardCount, 2, 'initial forward + one PARTIAL retry');
    assert.deepEqual(forwardedIds, [[1, 2], [2]], 'the retry must resend ONLY the unauthorized element (id 2), not the whole original batch');
    assert.equal(mutateCount, 1, 'the mutating call (id 1) must never be sent to the upstream a second time');
    assert.deepEqual(body.find((r) => r.id === 1).result, { mutated: 1, usedToken: 'tok-1' }, "id 1's first, already-successful response must survive untouched in the merged output");
    assert.equal(body.find((r) => r.id === 2).result.usedToken, 'tok-2', "id 2's retried response must be the one returned to the caller");
  });

  it('does NOT promote a FAILED subset retry\'s own HTTP status onto the merged response (Codex review, 2026-08-24, round 26)', async () => {
    // The original response is ALWAYS a 200 on this code path (a
    // transport-level 401 takes the whole-body retry instead) -- if the
    // narrower SUBSET retry itself fails at the transport level (a genuine
    // upstream 500, not a network error, which throws and is caught
    // upstream of this branch entirely), the merged BODY already correctly
    // falls back to the original text (id 1's success survives, id 2 keeps
    // its original UNAUTHORIZED error unchanged) -- but blindly spreading
    // the retry's own 500 onto the outer response would tell the caller the
    // WHOLE batch failed, inviting a blind full retry that replays the
    // already-successful mutating call all over again.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    let mutateCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse(`tok-${mintCount}`); },
      upstream: (init) => {
        forwardCount++;
        if (forwardCount === 1) {
          const bodyArr = JSON.parse(init.body);
          const responses = bodyArr.map((msg: any) => {
            if (msg.id === 1) {
              mutateCount++;
              return { jsonrpc: '2.0', id: 1, result: { mutated: mutateCount } };
            }
            return { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid delegated token', code: 'UNAUTHORIZED' }) }] } };
          });
          return new Response(JSON.stringify(responses), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        // The retry (id 2 only) fails at the transport level.
        return new Response('Internal Server Error', { status: 500 });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_tile_status', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } },
      ]),
    });

    assert.equal(res.status, 200, 'the retry subset failing at the transport level must not make the WHOLE merged response look like a transport failure');
    const body = (await res.json()) as any[];
    assert.equal(mutateCount, 1, 'the mutating call must still never be sent to the upstream a second time');
    assert.deepEqual(body.find((r) => r.id === 1).result, { mutated: 1 }, "id 1's already-successful response must survive untouched");
    assert.equal(
      JSON.parse(body.find((r) => r.id === 2).result.content[0].text).code,
      'UNAUTHORIZED',
      'id 2 keeps its original UNAUTHORIZED result since the retry itself never actually landed',
    );
  });

  it('does NOT retry on a real tool error that happens to be HTTP 200 but is not UNAUTHORIZED (e.g. a legitimate FORBIDDEN scope error)', async () => {
    // The fix above must be specific to UNAUTHORIZED -- retrying a
    // FORBIDDEN (correctly-enforced, not-in-scope) call would just waste a
    // mint and get the identical FORBIDDEN response again.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse(`tok-${mintCount}`); },
      upstream: () => {
        forwardCount++;
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: JSON.stringify({ error: "Scope 'studio.remove_tile' not granted", code: 'FORBIDDEN' }) }] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remove_tile', arguments: {} } }),
    });
    assert.equal(mintCount, 1, 'no force-refresh for a FORBIDDEN error');
    assert.equal(forwardCount, 1, 'no retry for a FORBIDDEN error');
  });

  it('caches the token across calls within the refresh buffer window (no re-mint per request)', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse('tok-1', 300); },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    for (let i = 0; i < 3; i++) {
      await fetch(handle!.url, {
        method: 'POST',
        headers: authedHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
      });
    }
    assert.equal(mintCount, 1, 'a long-lived (300s) token should not be re-minted for every call');
  });

  it('returns undefined (never throws) when the initial mint is PERMANENTLY refused (400), so attach is not aborted', async () => {
    const fetchImpl = (async (url: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) {
        return new Response(JSON.stringify({ error: 'Agent whatever is not registered' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;

    const logs: string[] = [];
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'whatever', fetchImpl, log: (l) => logs.push(l),
    });
    assert.equal(handle, undefined);
    assert.ok(logs.some((l) => l.includes('local MCP access unavailable')));
  });

  it('a 403 is NOT permanent any more (F0): the proxy still starts, so a later mint can recover', async () => {
    const fetchImpl = (async (url: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) {
        return new Response(JSON.stringify({ error: 'Agent x cannot be minted via the token API' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;
    const logs: string[] = [];
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'x', fetchImpl, log: (l) => logs.push(l),
    });
    assert.ok(handle, 'a refused mint must not cost the agent its MCP wiring for the whole session');
    assert.ok(logs.some((l) => l.includes('not available yet')));
  });

  it('a TRANSIENT scope-discovery failure (500) still starts the proxy, so the agent is wired for MCP', async () => {
    const fetchImpl = (async (url: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return new Response('nope', { status: 500 });
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;

    const logs: string[] = [];
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: (l) => logs.push(l),
    });
    assert.ok(handle, 'the agent reads MCP config only at launch — skipping the proxy now would disable MCP for the whole session');
    assert.ok(logs.some((l) => l.includes('not available yet')));
    assert.ok(!logs.some((l) => l.includes('access ready')), 'must not claim readiness it does not have');
  });

  it('RECOVERS: during a token outage the handshake and tools/list still pass, tools/call gets a retryable 503, then works', async () => {
    // The reported case: a resumed daemon whose account token had expired
    // (mint 401 until the daemon renews it). A real MCP client handshakes
    // first; if `initialize` failed it would mark the server dead for the
    // whole session, so the outage must only ever touch `tools/call`.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let accountToken = 'expired-at';
    const mintAuths: string[] = [];
    const forwarded: any[] = [];
    const fetchImpl = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) {
        const auth = String(init?.headers?.Authorization);
        mintAuths.push(auth);
        if (auth !== 'Bearer good-at') {
          return new Response(JSON.stringify({ error: 'Authentication required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
        }
        return mintResponse('tok-after-recovery', 300);
      }
      if (u === `${FAKE_UPSTREAM}/mcp`) {
        const body = JSON.parse(init.body);
        forwarded.push(body);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: { ok: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => accountToken, workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
      mintFailureBackoffMs: 0,
    });
    assert.ok(handle, 'a 401 at startup is transient — the daemon is still renewing the account token');

    const send = (msg: object) => fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(msg),
    });
    const toolCall = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } };

    // The agent's launch sequence, mid-outage.
    assert.equal((await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 200, 'initialize must not need a token');
    assert.equal((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 200);
    assert.equal((await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 200, 'tools/list must not need a token');
    const during = await send(toolCall);
    assert.equal(during.status, 503, 'still failing: a retryable 503, not a dead proxy');
    assert.equal(((await during.json()) as { code?: string }).code, 'MCP_TOKEN_UNAVAILABLE');
    assert.deepEqual(forwarded.map((m) => m.method), ['initialize', 'notifications/initialized', 'tools/list']);

    accountToken = 'good-at'; // the daemon's renewal landed
    const after = await send(toolCall);
    assert.equal(after.status, 200);
    assert.equal(forwarded.at(-1).params.arguments._delegatedToken, 'tok-after-recovery');
    assert.equal(mintAuths.at(-1), 'Bearer good-at');
  });

  it('backs off after a failed mint instead of hitting common-api on every tool call', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mints = 0;
    const fetchImpl = (async (url: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) { mints += 1; return new Response('{}', { status: 503 }); }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
      mintFailureBackoffMs: 60_000,
    });
    assert.ok(handle);
    for (let i = 0; i < 5; i++) {
      const res: Response = await fetch(handle!.url, {
        method: 'POST',
        headers: authedHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { retryAfterMs?: number };
      assert.ok(typeof body.retryAfterMs === 'number' && body.retryAfterMs > 0, 'tells the client when to retry');
    }
    assert.equal(mints, 1, 'only the startup mint — every call since was answered from the backoff');
  });

  it('during the backoff, keeps using a cached token that is near-expiry but still valid', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mints = 0;
    const forwarded: any[] = [];
    const fetchImpl = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) {
        mints += 1;
        // First mint: valid for 10s — inside the 15s early-refresh buffer, so
        // the next call tries to refresh. That refresh fails.
        return mints === 1 ? mintResponse('tok-still-valid', 10) : new Response('{}', { status: 503 });
      }
      if (u === `${FAKE_UPSTREAM}/mcp`) {
        forwarded.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
      mintFailureBackoffMs: 60_000,
    });
    const call = () => fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    // The early refresh fails on this first call, so it can only succeed by
    // falling back to the still-valid token.
    assert.equal((await call()).status, 200);
    assert.equal((await call()).status, 200, 'and again during the backoff');
    assert.equal(mints, 2, 'one failed early refresh, then the backoff holds');
    assert.ok(forwarded.every((m) => m.params.arguments._delegatedToken === 'tok-still-valid'));
  });

  for (const status of [404, 412]) {
    it(`treats a ${status} mint (workspace gone / terminated) as PERMANENT`, async () => {
      const fetchImpl = (async (url: any) => {
        const u = String(url);
        if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
        if (u.endsWith('/v1/mcp/tokens')) return new Response(JSON.stringify({ error: 'Workspace not found' }), { status });
        throw new Error(`unexpected fetch: ${u}`);
      }) as any;
      handle = await startMcpProxy({
        apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
      });
      assert.equal(handle, undefined);
    });
  }

  it('a startup mint that never resolves is aborted by mintTimeoutMs instead of hanging forever (Codex review, 2026-08-24)', async () => {
    // A real `fetch` rejects with an AbortError once its signal fires --
    // this fetchImpl mirrors that instead of just ignoring the signal, so
    // the test actually proves startMcpProxy's own abort wiring works, not
    // just that it eventually gives up waiting on its own.
    const fetchImpl = (async (_url: any, init?: any) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }) as any;

    const logs: string[] = [];
    const start = Date.now();
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude',
      fetchImpl, mintTimeoutMs: 20, log: (l) => logs.push(l),
    });
    assert.ok(handle, 'a timed-out startup mint is transient — the proxy still starts');
    assert.ok(Date.now() - start < 2000, 'must resolve promptly via the short mintTimeoutMs, not hang');
    assert.ok(logs.some((l) => l.includes('not available yet')));
  });

  it('a startup mint whose HEADERS arrive but whose BODY stalls is also aborted by mintTimeoutMs (Codex review, 2026-08-24, round 14)', async () => {
    // `fetch()` resolves as soon as response headers arrive, well before the
    // body is read. The original RequestTracker removed the controller from
    // its tracked set in a `finally` right after `fetch()` itself resolved --
    // if the upstream then stalled mid-BODY (this test's `json()` never
    // settles on its own), the controller was ALREADY untracked by the time
    // `abortAll()` ran at the timeout, so it had nothing left to abort and
    // `mint()`'s pending `res.json()` call hung forever. This test's `json()`
    // only ever settles via the abort signal, so it directly proves the
    // controller stays live through body consumption, not just headers.
    const fetchImpl = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) {
        return {
          ok: true,
          status: 201,
          json: () => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
        };
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;

    const logs: string[] = [];
    const start = Date.now();
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude',
      fetchImpl, mintTimeoutMs: 20, log: (l) => logs.push(l),
    });
    assert.ok(handle, 'a timed-out startup mint is transient — the proxy still starts');
    assert.ok(Date.now() - start < 2000, 'must resolve promptly via the short mintTimeoutMs, not hang on a stalled body');
    assert.ok(logs.some((l) => l.includes('not available yet')));
  });

  it('stop() aborts an in-flight forwarded request instead of waiting for it to finish (Codex review, 2026-08-24)', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardSignal: AbortSignal | undefined;
    // makeFetch's `upstream` hook returns a Response synchronously; the
    // forward call here needs to hang until aborted, so this test uses its
    // own fetchImpl instead of the shared helper.
    const hangingFetchImpl = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) return mintResponse('tok-1');
      if (u === `${FAKE_UPSTREAM}/mcp`) {
        forwardSignal = init?.signal;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl: hangingFetchImpl, log: () => {},
    });
    assert.ok(handle);

    // Fire a tools/call and let it reach the (hanging) forward fetch, but
    // don't await the response yet.
    const callPromise = fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    await waitUntil(() => forwardSignal !== undefined);
    assert.equal(forwardSignal!.aborted, false, 'sanity check: not aborted yet');

    const stopStart = Date.now();
    await withTimeout(handle!.stop(), 2000, 'stop() while a forward request is in flight');
    assert.ok(Date.now() - stopStart < 2000, 'stop() must not wait out the hanging upstream request');
    assert.equal(forwardSignal!.aborted, true, 'stop() must abort the in-flight forwarded request');

    // The client-side fetch settles (with a transport error, since the
    // server tore down mid-request) rather than hanging forever either.
    await callPromise.catch(() => undefined);
  });

  it('stop() aborts a forwarded request whose HEADERS already arrived but whose BODY is still stalled (Codex review, 2026-08-24, round 14)', async () => {
    // Distinct from the test above: there, the forward fetch() call ITSELF
    // never resolves. Here it resolves immediately (headers "arrived") and
    // only the body read (`res.text()`) stalls -- exactly the gap the
    // original RequestTracker missed, since it released the controller as
    // soon as fetch() resolved, before forwardOnce ever got to `res.text()`.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardSignal: AbortSignal | undefined;
    const hangingBodyFetchImpl = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) return scopesResponse();
      if (u.endsWith('/v1/mcp/tokens')) return mintResponse('tok-1');
      if (u === `${FAKE_UPSTREAM}/mcp`) {
        forwardSignal = init?.signal;
        return {
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          text: () => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
        };
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl: hangingBodyFetchImpl, log: () => {},
    });
    assert.ok(handle);

    const callPromise = fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    await waitUntil(() => forwardSignal !== undefined);
    assert.equal(forwardSignal!.aborted, false, 'sanity check: not aborted yet');

    const stopStart = Date.now();
    await withTimeout(handle!.stop(), 2000, 'stop() while a forward request body-read is stalled');
    assert.ok(Date.now() - stopStart < 2000, 'stop() must not wait out the hanging body read');
    assert.equal(forwardSignal!.aborted, true, 'stop() must abort the request even though headers already arrived');

    await callPromise.catch(() => undefined);
  });
});

describe('proxy authentication (Codex review, 2026-08-24, round 10)', () => {
  // Loopback binding keeps this off the local NETWORK but does nothing
  // against another process on the SAME host -- these tests prove the
  // listener itself refuses an unauthenticated caller BEFORE any minting or
  // upstream forwarding happens, not just that a legitimate caller with the
  // secret still works (already covered above).
  it('rejects a request with no secret header at all, without minting or forwarding', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse('tok-1'); },
      upstream: () => { forwardCount++; return new Response('{}', { status: 200 }); },
    });
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const startupMintCount = mintCount;

    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 401);
    assert.equal(mintCount, startupMintCount, 'no additional mint beyond the one at startup');
    assert.equal(forwardCount, 0, 'must never reach the upstream without a valid secret');
  });

  it('rejects a request with the WRONG secret', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const fetchImpl = makeFetch({});
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [SECRET_HEADER]: `${handle!.secret}-wrong` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 401);
  });

  it('accepts the SAME secret as an Authorization: Bearer token — the only form codex can send', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      upstream: () => {
        forwardCount++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'codex', fetchImpl, log: () => {},
    });

    const res = await fetch(handle!.url, {
      method: 'POST',
      // Deliberately NO `SECRET_HEADER` at all: codex's MCP client has no
      // custom-header support whatsoever, so this is exactly the request
      // shape it produces from `bearer_token_env_var`.
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle!.secret}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 200);
    // Paired "it actually happened" assertion: a 200 alone could come from
    // anywhere, so prove the request really was authenticated and forwarded.
    assert.equal(forwardCount, 1, 'an authenticated bearer request must reach the upstream');
    assert.deepEqual(JSON.parse(await res.text()), { jsonrpc: '2.0', id: 1, result: { ok: true } });
  });

  it('accepts a lowercase `bearer` scheme (RFC 7235 says the scheme is case-insensitive)', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      upstream: () => { forwardCount++; return new Response('{}', { status: 200 }); },
    });
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'codex', fetchImpl, log: () => {},
    });
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `bearer ${handle!.secret}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
    assert.equal(res.status, 200);
    assert.equal(forwardCount, 1);
  });

  it('rejects the WRONG secret in the bearer position too, without minting or forwarding', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let mintCount = 0;
    let forwardCount = 0;
    const fetchImpl = makeFetch({
      mintToken: () => { mintCount++; return mintResponse('tok-1'); },
      upstream: () => { forwardCount++; return new Response('{}', { status: 200 }); },
    });
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'codex', fetchImpl, log: () => {},
    });
    const startupMintCount = mintCount;

    // Both a same-length wrong value and a different-length one -- the
    // constant-time compare rejects on length before comparing, so the two
    // take different code paths and both must fail closed.
    // Flip one character: same length as the real secret, so this one gets
    // all the way to the constant-time compare rather than being rejected
    // by the length check.
    const wrongSameLength = (handle!.secret[0] === 'a' ? 'b' : 'a') + handle!.secret.slice(1);
    assert.equal(wrongSameLength.length, handle!.secret.length);
    assert.notEqual(wrongSameLength, handle!.secret);
    for (const wrong of [`${handle!.secret}-wrong`, wrongSameLength, '']) {
      const res = await fetch(handle!.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wrong}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
      });
      assert.equal(res.status, 401, `bearer "${wrong}" must be refused`);
    }
    assert.equal(mintCount, startupMintCount, 'no additional mint beyond the one at startup');
    assert.equal(forwardCount, 0, 'must never reach the upstream without a valid secret');
  });

  it('rejects an Authorization header that is not a Bearer scheme, even when it carries the right secret', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardCount = 0;
    const fetchImpl = makeFetch({ upstream: () => { forwardCount++; return new Response('{}', { status: 200 }); } });
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'codex', fetchImpl, log: () => {},
    });
    for (const value of [handle!.secret, `Basic ${handle!.secret}`, `Bearer${handle!.secret}`]) {
      const res = await fetch(handle!.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: value },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
      });
      assert.equal(res.status, 401, `Authorization: ${value} must be refused`);
    }
    assert.equal(forwardCount, 0);
  });

  it('a WRONG custom header does not become valid just because a correct bearer is also present (and vice versa)', async () => {
    // The two accepted locations must not be able to rescue each other into
    // a weaker check: each candidate goes through the same constant-time
    // compare, and one valid candidate is what authenticates -- so a request
    // carrying one good and one bad credential is accepted (the good one is
    // genuinely valid), while one carrying two bad ones is not.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    let forwardCount = 0;
    const fetchImpl = makeFetch({ upstream: () => { forwardCount++; return new Response('{}', { status: 200 }); } });
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl, log: () => {},
    });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} });

    const bothWrong = await fetch(handle!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [SECRET_HEADER]: 'nope', Authorization: 'Bearer nope' },
      body,
    });
    assert.equal(bothWrong.status, 401);
    assert.equal(forwardCount, 0, 'two wrong credentials must not add up to one right one');

    const oneRight = await fetch(handle!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [SECRET_HEADER]: 'nope', Authorization: `Bearer ${handle!.secret}` },
      body,
    });
    assert.equal(oneRight.status, 200);
    assert.equal(forwardCount, 1);
  });

  it('a secret from a PRIOR proxy start does not authenticate a new one via the bearer path either', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'codex', fetchImpl: makeFetch({}), log: () => {},
    });
    const staleSecret = handle!.secret;
    await handle!.stop();

    let forwardCount = 0;
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'codex',
      fetchImpl: makeFetch({ upstream: () => { forwardCount++; return new Response('{}', { status: 200 }); } }), log: () => {},
    });
    assert.notEqual(handle!.secret, staleSecret);
    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staleSecret}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
    });
    assert.equal(res.status, 401);
    assert.equal(forwardCount, 0);
  });

  it('issues a different secret on each proxy start', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl: makeFetch({}), log: () => {},
    });
    const firstSecret = handle!.secret;
    await handle!.stop();

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', fetchImpl: makeFetch({}), log: () => {},
    });
    assert.notEqual(handle!.secret, firstSecret, 'a secret from a prior attach must not authenticate a new one');
  });
});

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil: timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label}: timed out after ${ms}ms`)), ms)),
  ]);
}

describe('locally-served tools', () => {
  const LOCAL_TOOL = 'yolobridge_share_file';

  function localCtx(shared: string[]) {
    return {
      workspaceId: 'w1',
      implicitRoots: ['/project'],
      commonApiBaseUrl: 'https://api.example.com',
      checkImpl: (() => ({ approved: true, resolvedPath: '/project/real.mp4', root: '/project' })) as any,
      shareImpl: (async (p: string) => { shared.push(p); return { ok: true, assetId: 'asset-7' }; }) as any,
    };
  }

  it('serves a local tool WITHOUT forwarding it or minting a cloud token for it', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const upstreamCalls: any[] = [];
    const mintCalls: any[] = [];
    const shared: string[] = [];
    const fetchImpl = makeFetch({
      mintCalls,
      upstream: (init) => {
        upstreamCalls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {}, localTools: localCtx(shared),
    });
    const mintsAfterStartup = mintCalls.length;

    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: LOCAL_TOOL, arguments: { path: '/project/link.mp4' } },
      }),
    });

    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.match(body.result.content[0].text, /asset-7/);

    // The operator's file must not become a cloud request.
    assert.deepEqual(upstreamCalls, [], 'a local tool call must never be forwarded');
    // ...nor cause a delegated cloud credential to be minted for it.
    assert.equal(mintCalls.length, mintsAfterStartup, 'no extra mint for a local-only call');
    // ...and the upload opened the RESOLVED path, not the one passed in.
    assert.deepEqual(shared, ['/project/real.mp4']);
  });

  it('advertises the local tool in tools/list alongside the forwarded cloud ones', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const fetchImpl = makeFetch({
      upstream: () => new Response(JSON.stringify({
        jsonrpc: '2.0', id: 5, result: { tools: [{ name: 'studio_list_tiles' }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {}, localTools: localCtx([]),
    });

    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }),
    });
    const names = ((await res.json()) as any).result.tools.map((t: any) => t.name);
    assert.ok(names.includes('studio_list_tiles'), 'cloud tools must survive augmentation');
    assert.ok(names.includes(LOCAL_TOOL));
  });

  it('stays a pure forwarder when no local tools are configured', async () => {
    // Omitting `localTools` must change nothing — an older attach path, or a
    // future caller that does not want them, keeps the previous behaviour.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const upstreamCalls: any[] = [];
    const fetchImpl = makeFetch({
      upstream: (init) => {
        upstreamCalls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {},
    });
    await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: LOCAL_TOOL, arguments: { path: '/x' } },
      }),
    });
    assert.equal(upstreamCalls.length, 1, 'with no local tools configured it forwards like anything else');
  });
});

describe('locally-served tools — a MIXED batch keeps both halves', () => {
  it('forwards the cloud calls, answers the local one here, and returns both', async () => {
    // The batch path is where a half can silently vanish: answer locally and
    // forget to forward the rest, or forward and drop the local reply.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const upstreamCalls: any[] = [];
    const shared: string[] = [];
    const fetchImpl = makeFetch({
      upstream: (init) => {
        const sent = JSON.parse(init.body);
        upstreamCalls.push(sent);
        return new Response(JSON.stringify(
          (Array.isArray(sent) ? sent : [sent]).map((m: any) => ({ jsonrpc: '2.0', id: m.id, result: { ok: true } })),
        ), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {},
      localTools: {
        workspaceId: 'w1', implicitRoots: ['/project'],
        commonApiBaseUrl: 'https://api.example.com',
        checkImpl: (() => ({ approved: true, resolvedPath: '/project/real.mp4', root: '/project' })) as any,
        shareImpl: (async (p: string) => { shared.push(p); return { ok: true, assetId: 'asset-9' }; }) as any,
      },
    });

    const res = await fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'studio_list_tiles' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'yolobridge_share_file', arguments: { path: '/project/link.mp4' } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'studio_read_file' } },
      ]),
    });

    // The CLOUD half really went to the cloud, and only that half.
    assert.equal(upstreamCalls.length, 1);
    assert.deepEqual(upstreamCalls[0].map((m: any) => m.id), [1, 3], 'the local call must not be forwarded');

    // Both halves come back.
    const ids = ((await res.json()) as any[]).map((m) => m.id).sort();
    assert.deepEqual(ids, [1, 2, 3], 'neither half may be lost');
    assert.deepEqual(shared, ['/project/real.mp4']);
  });
});

describe('locally-served tools — failure paths must not leak or lose the local half', () => {
  function ctxFor(shared: string[]) {
    return {
      workspaceId: 'w1', implicitRoots: ['/project'],
      commonApiBaseUrl: 'https://api.example.com',
      checkImpl: (() => ({ approved: true, resolvedPath: '/project/real.mp4', root: '/project' })) as any,
      shareImpl: (async (p: string) => { shared.push(p); return { ok: true, assetId: 'asset-7' }; }) as any,
    };
  }
  const mixedBatch = JSON.stringify([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'studio_list_tiles' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'yolobridge_share_file', arguments: { path: '/project/link.mp4' } } },
  ]);

  it('never re-forwards the local call on a 401 RETRY', async () => {
    // The retry path skips the interception, so it is the one place the local
    // call could reach the cloud despite everything above it.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const forwarded: any[] = [];
    let n = 0;
    const fetchImpl = makeFetch({
      upstream: (init) => {
        forwarded.push(JSON.parse(init.body));
        n++;
        if (n === 1) return new Response('unauthorized', { status: 401 });
        return new Response(JSON.stringify([{ jsonrpc: '2.0', id: 1, result: { ok: true } }]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {}, localTools: ctxFor([]),
    });
    await fetch(handle!.url, {
      method: 'POST', headers: authedHeaders({ 'Content-Type': 'application/json' }), body: mixedBatch,
    });

    assert.ok(forwarded.length >= 2, 'expected an initial send and a retry');
    for (const sent of forwarded) {
      const names = (Array.isArray(sent) ? sent : [sent]).map((m: any) => m?.params?.name);
      assert.ok(!names.includes('yolobridge_share_file'),
        'the local call must never be forwarded, retry included');
    }
  });

  it('still returns the local result when the CLOUD half cannot be sent', () => {
    // Tested directly on the merge, not through a live proxy: reaching the
    // token-unavailable branch needs a cached token to expire mid-request, and
    // the first version of this test guarded on `if (!handle) return`, which
    // made it assert NOTHING whenever the scenario failed to set up. A test
    // that can silently skip its own subject is worse than no test.
    //
    // The property: the local half already uploaded a file, so its reply must
    // survive, and each un-forwardable id must be told explicitly rather than
    // left unanswered.
    const local = JSON.stringify([{ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'Shared as asset asset-7.' }] } }]);
    const pending = JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'studio_list_tiles' } }]);

    const merged = JSON.parse(mergeLocalWithRemoteFailure(local, pending, 'MCP token unavailable'));
    const byId = new Map<any, any>(merged.map((m: any) => [m.id, m]));

    assert.ok(byId.get(2)?.result, 'the completed local upload must still be reported');
    assert.match(byId.get(2).result.content[0].text, /asset-7/);
    assert.ok(byId.get(1)?.error, 'the id we could not forward must get an explicit error');
    assert.match(byId.get(1).error.message, /token unavailable/);
  });
});

describe('locally-served tools — response rewriting is negotiated, not assumed', () => {
  function ctxFor(shared: string[]) {
    return {
      workspaceId: 'w1', implicitRoots: ['/project'],
      commonApiBaseUrl: 'https://api.example.com',
      checkImpl: (() => ({ approved: true, resolvedPath: '/project/real.mp4', root: '/project' })) as any,
      shareImpl: (async (p: string) => { shared.push(p); return { ok: true, assetId: 'asset-7' }; }) as any,
    };
  }

  it('ALWAYS advertises both content types — narrowing them 406s the upstream', async () => {
    // Load-bearing. An earlier attempt asked for `application/json` only on
    // requests whose reply gets rewritten, to dodge SSE framing. The MCP SDK's
    // StreamableHTTPServerTransport returns 406 unless the client accepts BOTH
    // application/json and text/event-stream, so that would have broken tool
    // discovery outright rather than simplifying anything.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const accepts: string[] = [];
    const fetchImpl = makeFetch({
      upstream: (init) => {
        accepts.push(String(init.headers?.Accept ?? ''));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 5, result: { tools: [] } }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {}, localTools: ctxFor([]),
    });
    await fetch(handle!.url, {
      method: 'POST', headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }),
    });

    for (const a of accepts) {
      assert.match(a, /application\/json/);
      assert.match(a, /text\/event-stream/, 'both are required or the upstream 406s');
    }
  });

  it('augments a tools/list delivered as an SSE STREAM, not just as JSON', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const fetchImpl = makeFetch({
      upstream: () => new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 5, result: { tools: [{ name: 'studio_list_tiles' }] } })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {}, localTools: ctxFor([]),
    });
    const res = await fetch(handle!.url, {
      method: 'POST', headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }),
    });
    const text = await res.text();
    assert.match(text, /^event: message/m, 'the client negotiated a stream; keep the framing');
    assert.match(text, /yolobridge_share_file/, 'the local tool must be discoverable over SSE too');
    assert.match(text, /studio_list_tiles/, 'cloud tools must survive');
  });

  it('keeps BOTH halves of a mixed batch when the cloud half arrives as SSE', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const shared: string[] = [];
    const fetchImpl = makeFetch({
      upstream: () => new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {}, localTools: ctxFor(shared),
    });
    const res = await fetch(handle!.url, {
      method: 'POST', headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'studio_list_tiles' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'yolobridge_share_file', arguments: { path: '/project/link.mp4' } } },
      ]),
    });
    const text = await res.text();
    // Both ids present, in whatever framing the upstream chose.
    assert.match(text, /"id":1/, 'the cloud half must not be discarded by an SSE reply');
    assert.match(text, /asset-7/, 'the local half must be reported');
    assert.deepEqual(shared, ['/project/real.mp4']);
  });

  it('answers 200 with the local result even when the cloud half errors', async () => {
    // The file is already uploaded. Propagating a 500 invites the client to
    // reject the response unread and retry — uploading it twice.
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const shared: string[] = [];
    const fetchImpl = makeFetch({
      upstream: () => new Response('upstream exploded', { status: 500 }),
    });

    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1',
      agentId: 'claude', fetchImpl, log: () => {}, localTools: ctxFor(shared),
    });

    const res = await fetch(handle!.url, {
      method: 'POST', headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'studio_list_tiles' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'yolobridge_share_file', arguments: { path: '/project/link.mp4' } } },
      ]),
    });

    assert.equal(res.status, 200, 'a completed local upload must not be hidden behind a cloud 5xx');
    const body = (await res.json()) as any[];
    const byId = new Map<any, any>(body.map((m: any) => [m.id, m]));
    assert.match(byId.get(2).result.content[0].text, /asset-7/, 'the upload is reported');
    assert.ok(byId.get(1).error, 'the cloud id gets an explicit error rather than silence');
    assert.deepEqual(shared, ['/project/real.mp4']);
  });
});

describe('F0: request only publicly mintable scopes, retry a refused (403) mint on a capped backoff', () => {
  const MIXED_SCOPES = ['studio.list_tiles', 'a2a.send', 'studio.send_to_tile', 'a2a.discover', 'mogul.customer_messages'];

  /** Scope discovery answers `scopesBody`; the mint answers `mint(n)` for the
   *  n-th (1-based) mint call; `FAKE_UPSTREAM` echoes. */
  function f0Fetch(opts: { scopesBody: object; mintCalls: any[]; mint?: (n: number) => Response; forwarded?: any[] }) {
    return (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/v1/mcp/scopes')) {
        return new Response(JSON.stringify(opts.scopesBody), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/v1/mcp/tokens')) {
        opts.mintCalls.push({ body: JSON.parse(init.body), headers: init.headers });
        return opts.mint ? opts.mint(opts.mintCalls.length) : mintResponse('tok-1', 300);
      }
      if (u === `${FAKE_UPSTREAM}/mcp`) {
        const body = JSON.parse(init.body);
        opts.forwarded?.push(body);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: { ok: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as any;
  }

  function refused403(extra: object = {}): Response {
    return new Response(JSON.stringify({
      error: 'Explicit A2A mint requires the internal qualified owner path',
      code: 'FORBIDDEN',
      reason: 'auth-parent-denied',
      ...extra,
    }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  }

  function toolCall(id = 1) {
    return fetch(handle!.url, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'list_tiles', arguments: {} } }),
    });
  }

  it('issuance map present (common-api #5027): requests ONLY the scopes marked public', async () => {
    const mintCalls: any[] = [];
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', log: () => {},
      fetchImpl: f0Fetch({
        mintCalls,
        scopesBody: {
          scopes: MIXED_SCOPES,
          issuance: {
            'studio.list_tiles': 'public',
            'a2a.send': 'interactive-a2a',
            'studio.send_to_tile': 'public',
            'a2a.discover': 'interactive-a2a',
            'mogul.customer_messages': 'server-minted',
          },
        },
      }),
    });
    assert.ok(handle, 'the proxy comes UP on a #5027 server');
    assert.equal(mintCalls.length, 1);
    assert.deepEqual(mintCalls[0].body.scopes, ['studio.list_tiles', 'studio.send_to_tile']);
  });

  it('issuance map ABSENT (pre-#5027, production today): every listed scope EXCEPT the a2a.* family', async () => {
    const mintCalls: any[] = [];
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', log: () => {},
      // A pre-#5027 mint 403s the WHOLE request if it names any a2a.* scope —
      // modelled here, so the test fails if one slips through.
      fetchImpl: f0Fetch({
        mintCalls,
        scopesBody: { scopes: MIXED_SCOPES },
        mint: () => (mintCalls.at(-1).body.scopes.some((s: string) => s.startsWith('a2a.')) ? refused403() : mintResponse('tok-1', 300)),
      }),
    });
    assert.ok(handle, 'the proxy comes UP on a pre-#5027 server');
    assert.equal(mintCalls.length, 1);
    assert.deepEqual(mintCalls[0].body.scopes, ['studio.list_tiles', 'studio.send_to_tile', 'mogul.customer_messages'],
      'no a2a.* scope (the F0 trigger); the rest is left for the mint to narrow, as before');
  });

  it('a MALFORMED issuance (not a plain object) is treated as absent — the same a2a-excluding fallback', () => {
    for (const issuance of [null, 'public', ['public'], 42]) {
      assert.deepEqual(selectMintableScopes({ scopes: MIXED_SCOPES, issuance }).scopes,
        ['studio.list_tiles', 'studio.send_to_tile', 'mogul.customer_messages'], `issuance=${JSON.stringify(issuance)}`);
    }
  });

  it('UNKNOWN issuance values (and scopes missing from the map) are excluded, fail-closed, and logged once per value', async () => {
    const mintCalls: any[] = [];
    const logs: string[] = [];
    let t = Date.now();
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', log: (l) => logs.push(l),
      now: () => t,
      fetchImpl: f0Fetch({
        mintCalls,
        scopesBody: {
          scopes: ['studio.list_tiles', 'studio.future_a', 'studio.future_b', 'studio.unmapped'],
          issuance: { 'studio.list_tiles': 'public', 'studio.future_a': 'owner-only', 'studio.future_b': 'owner-only' },
        },
      }),
    });
    assert.ok(handle);
    assert.deepEqual(mintCalls[0].body.scopes, ['studio.list_tiles']);
    // A second mint (the token aged past its refresh point) must not repeat the warnings.
    t += 300_000;
    assert.equal((await toolCall()).status, 200);
    assert.equal(mintCalls.length, 2);
    const unknownLogs = logs.filter((l) => l.includes('does not know'));
    assert.equal(unknownLogs.length, 2, `one per distinct value: ${JSON.stringify(unknownLogs)}`);
    assert.ok(unknownLogs.some((l) => l.includes('"owner-only"')));
    assert.ok(unknownLogs.some((l) => l.includes('(missing)')));
  });

  for (const [label, scopesBody] of [
    ['issuance map marks nothing public', { scopes: ['a2a.send', 'mogul.customer_messages'], issuance: { 'a2a.send': 'interactive-a2a', 'mogul.customer_messages': 'server-minted' } }],
    ['no map and only a2a.* listed', { scopes: ['a2a.send', 'a2a.discover'] }],
  ] as const) {
    it(`an EMPTY public set (${label}) is a clear error with NO mint call`, async () => {
      const mintCalls: any[] = [];
      const logs: string[] = [];
      handle = await startMcpProxy({
        apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', log: (l) => logs.push(l),
        fetchImpl: f0Fetch({ mintCalls, scopesBody }),
      });
      assert.equal(mintCalls.length, 0, 'a mint certain to be refused is not attempted');
      assert.ok(handle, 'still starts: the advertisement may change, retried on the refusal backoff');
      assert.ok(logs.some((l) => l.includes('no publicly mintable MCP scopes')), JSON.stringify(logs));
    });
  }

  it('a 403 mint is retried with backoff and RECOVERS once the mint answers 200; the log carries the reason, never a token', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const mintCalls: any[] = [];
    const forwarded: any[] = [];
    const logs: string[] = [];
    let t = Date.now();
    let refuse = true;
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'ACCOUNT-SECRET-at', workspaceId: 'w1', agentId: 'claude', log: (l) => logs.push(l),
      now: () => t, mintFailureBackoffMs: 1_000,
      fetchImpl: f0Fetch({
        mintCalls, forwarded, scopesBody: { scopes: ALL_SCOPES },
        mint: () => (refuse ? refused403({ refusedScopes: [{ scope: 'a2a.send', reason: 'interactive-a2a-only' }] }) : mintResponse('MINTED-SECRET-tok', 300)),
      }),
    });
    assert.ok(handle, 'a 403 at startup is retryable — the proxy comes up');
    assert.equal(mintCalls.length, 1);

    const during = await toolCall();
    assert.equal(during.status, 503);
    const duringBody = (await during.json()) as { code?: string; retryAfterMs?: number };
    assert.equal(duringBody.code, 'MCP_TOKEN_UNAVAILABLE');
    assert.equal(duringBody.retryAfterMs, 1_000);
    assert.equal(mintCalls.length, 1, 'answered from the backoff — no hot loop against the mint');

    refuse = false; // the server-side fix lands
    t += 1_000;
    const after = await toolCall();
    assert.equal(after.status, 200);
    assert.equal(mintCalls.length, 2);
    assert.equal(forwarded.at(-1).params.arguments._delegatedToken, 'MINTED-SECRET-tok');

    const refusal = logs.filter((l) => l.includes('refused the mint'));
    assert.equal(refusal.length, 1, 'one line for the backoff transition, not one per tool call');
    assert.match(refusal[0], /HTTP 403/);
    assert.match(refusal[0], /code FORBIDDEN; reason auth-parent-denied/);
    assert.match(refusal[0], /internal qualified owner path/);
    assert.match(refusal[0], /refused scopes: a2a\.send/);
    assert.ok(logs.some((l) => l.includes('minted after 1 refused attempt')));
    for (const l of logs) {
      assert.ok(!l.includes('ACCOUNT-SECRET'), `account token leaked into a log line: ${l}`);
      assert.ok(!l.includes('MINTED-SECRET'), `minted token leaked into a log line: ${l}`);
      assert.ok(!/authorization|bearer/i.test(l), `auth header material in a log line: ${l}`);
    }
  });

  it('the 403 backoff doubles per consecutive refusal and is CAPPED; it logs only on a transition', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const mintCalls: any[] = [];
    const logs: string[] = [];
    let t = Date.now();
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', log: (l) => logs.push(l),
      now: () => t, mintFailureBackoffMs: 1_000, mintRefusalBackoffMaxMs: 4_000,
      fetchImpl: f0Fetch({ mintCalls, scopesBody: { scopes: ALL_SCOPES }, mint: () => refused403() }),
    });
    assert.ok(handle);
    // Startup was refusal #1 (1s). Each step: wait out the current backoff, call, read the next one.
    const delays: number[] = [];
    let wait = 1_000;
    for (let i = 0; i < 5; i++) {
      t += wait;
      const res = await toolCall(i);
      assert.equal(res.status, 503);
      wait = ((await res.json()) as { retryAfterMs: number }).retryAfterMs;
      delays.push(wait);
    }
    assert.deepEqual(delays, [2_000, 4_000, 4_000, 4_000, 4_000], 'doubles, then holds at the cap');
    assert.equal(mintCalls.length, 6, 'exactly one mint per backoff window');
    const transitions = logs.filter((l) => l.includes('refused the mint'));
    assert.deepEqual(transitions.map((l) => /retrying in (\d+)s/.exec(l)?.[1]), ['1', '2', '4'], JSON.stringify(transitions));
    assert.match(transitions[2], /\(the maximum\)/);
  });

  it('a successful mint that reports refusedScopes logs the names once (not every re-mint)', async () => {
    process.env.YOLOBRIDGE_MCP_URL = FAKE_UPSTREAM;
    const mintCalls: any[] = [];
    const logs: string[] = [];
    let t = Date.now();
    const withRefusals = () => new Response(JSON.stringify({
      token: 'tok-partial', expiresAt: futureIso(300), refusedScopes: [{ scope: 'a2a.send', reason: 'interactive-a2a-only' }],
    }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    handle = await startMcpProxy({
      apiUrl: 'https://api.example.com', getAccessToken: () => 'at', workspaceId: 'w1', agentId: 'claude', log: (l) => logs.push(l),
      now: () => t,
      fetchImpl: f0Fetch({ mintCalls, scopesBody: { scopes: ALL_SCOPES }, mint: withRefusals }),
    });
    t += 300_000;
    assert.equal((await toolCall()).status, 200);
    assert.equal(mintCalls.length, 2);
    const lines = logs.filter((l) => l.includes('does not grant'));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /a2a\.send/);
    assert.ok(!lines[0].includes('tok-partial'));
  });
});
