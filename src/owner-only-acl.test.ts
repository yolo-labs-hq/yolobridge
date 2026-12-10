import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  applyOwnerOnlyAcl,
  currentUserSid,
  defaultAclDeps,
  OwnerOnlyAclError,
  ownerOnlyViolation,
  parseDacl,
  type OwnerOnlyAclDeps,
} from './owner-only-acl.js';
import { createFsIO } from './config-store.js';

const SID = 'S-1-5-21-111-222-333-1001';
const OTHER = 'S-1-5-21-111-222-333-1002';
const ICACLS = 'C:\\Windows\\System32\\icacls.exe';
const WHOAMI = 'C:\\Windows\\System32\\whoami.exe';

/**
 * A fake Windows: an in-memory DACL per path that the fake `icacls` mutates
 * the way the real one does for the argv shapes we use.
 */
function fakeWindows(initial: string, opts: { failGrant?: boolean; failGrantFor?: (target: string) => boolean; ignoreRemove?: boolean; whoami?: string } = {}) {
  const dacls = new Map<string, string>();
  const calls: Array<{ file: string; args: string[] }> = [];
  const deps: OwnerOnlyAclDeps = {
    platform: 'win32',
    systemRoot: 'C:\\Windows',
    run(file, args) {
      calls.push({ file, args });
      if (file === WHOAMI) return opts.whoami ?? `"host\\alice","${SID}"\r\n`;
      assert.equal(file, ICACLS);
      const [target, verb] = args;
      const cur = dacls.get(target) ?? initial;
      if (verb === '/inheritance:r') {
        if (opts.failGrant || opts.failGrantFor?.(target)) throw new Error('Access is denied.');
        const grant = args[3];
        const inheritFlags = grant.includes('(OI)(CI)') ? 'OICI' : '';
        // Inherited ACEs go; explicit ones stay; the grant replaces the user's.
        const kept = parseDacl(cur).aces.filter((a) => !a.flags.includes('ID') && a.sid !== SID);
        const aces = [`(A;${inheritFlags};FA;;;${SID})`, ...kept.map((a) => `(${a.type};${a.flags};${a.rights};;;${a.sid})`)];
        dacls.set(target, `D:PAI${aces.join('')}`);
        return '';
      }
      if (verb === '/remove') {
        if (opts.ignoreRemove) return '';
        const sid = args[2].slice(1);
        const d = parseDacl(cur);
        dacls.set(target, `D:${d.flags}${d.aces.filter((a) => a.sid !== sid).map((a) => `(${a.type};${a.flags};${a.rights};;;${a.sid})`).join('')}`);
        return '';
      }
      throw new Error(`unexpected icacls verb ${verb}`);
    },
    readSddl: (target) => dacls.get(target) ?? initial,
  };
  return { deps, calls, dacls };
}

const INHERITED = `D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${SID})`;

describe('parseDacl / ownerOnlyViolation', () => {
  it('parses flags and ACEs, resolving SDDL aliases to SIDs', () => {
    const d = parseDacl(INHERITED);
    assert.equal(d.flags, 'AI');
    assert.deepEqual(
      d.aces.map((a) => a.sid),
      ['S-1-5-18', 'S-1-5-32-544', SID],
    );
  });

  it('rejects garbage instead of guessing', () => {
    assert.throws(() => parseDacl('nonsense'), OwnerOnlyAclError);
    assert.throws(() => parseDacl('D:P(A;;FA)'), OwnerOnlyAclError);
    assert.throws(() => parseDacl('D:P(A;;FA;;;S-1-5-18)junk'), OwnerOnlyAclError);
  });

  it('accepts exactly: protected, only the user, full control', () => {
    assert.equal(ownerOnlyViolation(parseDacl(`D:PAI(A;OICI;FA;;;${SID})`), SID), undefined);
    assert.match(ownerOnlyViolation(parseDacl(`D:AI(A;;FA;;;${SID})`), SID)!, /inheritance/);
    assert.match(ownerOnlyViolation(parseDacl(`D:P(A;;FA;;;${SID})(A;;FR;;;${OTHER})`), SID)!, new RegExp(OTHER));
    assert.match(ownerOnlyViolation(parseDacl(`D:P(D;;FA;;;${OTHER})(A;;FA;;;${SID})`), SID)!, /other principals/);
    assert.match(ownerOnlyViolation(parseDacl(`D:P(A;;FR;;;${SID})`), SID)!, /full control/);
    assert.match(ownerOnlyViolation(parseDacl('D:P'), SID)!, /full control/);
  });
});

describe('currentUserSid', () => {
  it('reads the SID from whoami by absolute System32 path', () => {
    const { deps, calls } = fakeWindows(INHERITED);
    assert.equal(currentUserSid(deps), SID);
    assert.deepEqual(calls[0], { file: WHOAMI, args: ['/user', '/fo', 'csv', '/nh'] });
  });

  it('refuses output that is not a SID (never passes it to icacls)', () => {
    const { deps } = fakeWindows(INHERITED, { whoami: '"host\\alice","S-1-5-21; & calc"' });
    assert.throws(() => currentUserSid(deps), /SID/);
  });
});

describe('applyOwnerOnlyAcl', () => {
  it('is a no-op off Windows', () => {
    const { deps, calls } = fakeWindows(INHERITED);
    applyOwnerOnlyAcl('/x', 'file', { ...deps, platform: 'linux' });
    assert.equal(calls.length, 0);
  });

  it('strips inheritance, grants only the user, and verifies (file)', () => {
    const { deps, calls, dacls } = fakeWindows(INHERITED);
    applyOwnerOnlyAcl('C:\\u\\auth.json', 'file', deps);
    assert.deepEqual(calls[1], {
      file: ICACLS,
      args: ['C:\\u\\auth.json', '/inheritance:r', '/grant:r', `*${SID}:(F)`, '/Q'],
    });
    assert.equal(dacls.get('C:\\u\\auth.json'), `D:PAI(A;;FA;;;${SID})`);
  });

  it('grants with (OI)(CI) on the directory so new files start owner-only', () => {
    const { deps, calls } = fakeWindows(INHERITED);
    applyOwnerOnlyAcl('C:\\u\\yolobridge', 'dir', deps);
    assert.equal(calls[1].args[3], `*${SID}:(OI)(CI)(F)`);
  });

  it('removes leftover explicit entries for other principals', () => {
    const { deps, calls, dacls } = fakeWindows(`D:(A;;FR;;;${OTHER})(A;;FA;;;BU)(A;ID;FA;;;SY)`);
    applyOwnerOnlyAcl('C:\\u\\auth.json', 'file', deps);
    const removed = calls.filter((c) => c.args[1] === '/remove').map((c) => c.args[2]);
    assert.deepEqual(removed.sort(), [`*${OTHER}`, '*S-1-5-32-545'].sort());
    assert.equal(dacls.get('C:\\u\\auth.json'), `D:PAI(A;;FA;;;${SID})`);
  });

  it('fails CLOSED with a clear error when icacls fails', () => {
    const { deps } = fakeWindows(INHERITED, { failGrant: true });
    assert.throws(() => applyOwnerOnlyAcl('C:\\u\\auth.json', 'file', deps), (err: unknown) => {
      assert.ok(err instanceof OwnerOnlyAclError);
      assert.match(err.message, /could not restrict C:\\u\\auth\.json to the current user: Access is denied/);
      return true;
    });
  });

  it('fails CLOSED when the read-back ACL is still not owner-only', () => {
    const { deps } = fakeWindows(`D:(A;;FR;;;${OTHER})`, { ignoreRemove: true });
    assert.throws(() => applyOwnerOnlyAcl('C:\\u\\auth.json', 'file', deps), /not owner-only after hardening: other principals/);
  });

  it('fails CLOSED on an unrecognised principal alias rather than guessing', () => {
    const { deps } = fakeWindows('D:(A;;FR;;;OW)');
    assert.throws(() => applyOwnerOnlyAcl('C:\\u\\auth.json', 'file', deps), /unexpected principal "OW"/);
  });
});

describe('config-store real IO with the ACL layer mocked', () => {
  function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'yb-acl-io-'));
  }

  it('hardens the directory before writing, then the file', () => {
    const root = tmpDir();
    try {
      const order: string[] = [];
      const { deps } = fakeWindows(INHERITED);
      const io = createFsIO({
        ...deps,
        run: (file, args) => {
          if (args[1] === '/inheritance:r') order.push(`${args[3].includes('(OI)') ? 'dir' : 'file'}:${fs.existsSync(path.join(root, 'cfg', 'auth.json'))}`);
          return deps.run(file, args);
        },
      });
      io.writeFile(path.join(root, 'cfg', 'auth.json'), '{"x":1}');
      // Secured replacement: the dir is hardened while auth.json does not exist
      // yet; then the FRESH, still-EMPTY temp file is hardened before any secret
      // is written to it and before it replaces auth.json. No ACL work follows
      // the commit.
      assert.deepEqual(order, ['dir:false', 'file:false']);
      io.writeFile(path.join(root, 'cfg', 'attachment.json'), '{}');
      // No verification cache: the CURRENT directory is re-verified on every write.
      assert.deepEqual(order, ['dir:false', 'file:false', 'dir:true', 'file:true']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the secret and throws if the file ACL cannot be applied', () => {
    const root = tmpDir();
    try {
      const { deps } = fakeWindows(INHERITED);
      const io = createFsIO({
        ...deps,
        run: (file, args) => {
          if (args[1] === '/inheritance:r' && !args[3].includes('(OI)')) throw new Error('Access is denied.');
          return deps.run(file, args);
        },
      });
      const file = path.join(root, 'cfg', 'auth.json');
      assert.throws(() => io.writeFile(file, '{"refreshToken":"rt"}'), OwnerOnlyAclError);
      assert.equal(fs.existsSync(file), false, 'no credential left behind under an unverified ACL');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes nothing if the directory cannot be hardened', () => {
    const root = tmpDir();
    try {
      const { deps } = fakeWindows(INHERITED, { failGrant: true });
      const io = createFsIO(deps);
      const file = path.join(root, 'cfg', 'auth.json');
      assert.throws(() => io.writeFile(file, '{}'), OwnerOnlyAclError);
      assert.equal(fs.existsSync(file), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('on POSIX keeps the 0700 directory / 0600 file modes', { skip: process.platform === 'win32' && 'POSIX file modes do not apply on Windows (the ACL tests cover it)' }, () => {
    const root = tmpDir();
    try {
      const io = createFsIO();
      const file = path.join(root, 'cfg', 'auth.json');
      io.writeFile(file, '{}');
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// Legacy files: written by yolobridge <= 0.37.2 under the parent folder's
// broader ACL, possibly with an extra EXPLICIT entry (here: Users read).
const LEGACY_EXPLICIT = `D:AI(A;;FR;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${SID})`;
const OWNER_ONLY_FILE = `D:PAI(A;;FA;;;${SID})`;

describe('legacy credential files (harden before first read / before replacing)', () => {
  const tmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'yb-acl-legacy-unit-'));

  it('repairs and verifies a legacy file BEFORE the first read, then returns its contents', () => {
    const root = tmpDir();
    try {
      const { deps, dacls } = fakeWindows(LEGACY_EXPLICIT);
      const file = path.join(root, 'cfg', 'auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"synthetic-rt"}');
      const io = createFsIO(deps);
      assert.equal(io.readFile(file), '{"refreshToken":"synthetic-rt"}');
      assert.equal(ownerOnlyViolation(parseDacl(dacls.get(file)!), SID), undefined);
      assert.equal(ownerOnlyViolation(parseDacl(dacls.get(path.dirname(file))!), SID), undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails CLOSED with an actionable error when a legacy file cannot be restricted (no contents returned)', () => {
    const root = tmpDir();
    try {
      const file = path.join(root, 'cfg', 'auth.json');
      const { deps } = fakeWindows(LEGACY_EXPLICIT, { failGrantFor: (t) => t === file });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"synthetic-rt"}');
      const io = createFsIO(deps);
      assert.throws(
        () => io.readFile(file),
        (err: Error) => err instanceof OwnerOnlyAclError && /attach again/.test(err.message) && !/synthetic-rt/.test(err.message),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns undefined for a missing file without touching any ACL', () => {
    const root = tmpDir();
    try {
      const { deps, calls } = fakeWindows(LEGACY_EXPLICIT);
      assert.equal(createFsIO(deps).readFile(path.join(root, 'cfg', 'auth.json')), undefined);
      assert.equal(calls.length, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes new secret bytes into a FRESH hardened file and only then replaces a legacy target', () => {
    const root = tmpDir();
    try {
      const { deps, calls, dacls } = fakeWindows(LEGACY_EXPLICIT);
      const file = path.join(root, 'cfg', 'auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"old-synthetic"}');
      // A FRESH broad target, written WITHOUT a prior read (no read repair).
      createFsIO(deps).writeFile(file, '{"refreshToken":"new-synthetic"}');
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"refreshToken":"new-synthetic"}');
      // The temp file was hardened (an icacls /inheritance:r call on it) and
      // verified owner-only before the rename.
      const tmpGrant = calls.find((c) => /\.auth\.json\.\d+\.[0-9a-f]+\.tmp$/.test(c.args[0]) && c.args[1] === '/inheritance:r');
      assert.ok(tmpGrant, `no hardening of a temp file before the replace: ${JSON.stringify(calls.map((c) => c.args.slice(0, 2)))}`);
      assert.equal(ownerOnlyViolation(parseDacl(dacls.get(tmpGrant!.args[0])!), SID), undefined);
      // ALL fallible ACL work precedes the commit: no icacls call ever targets
      // the record's own path during a write. No temp file is left behind.
      assert.deepEqual(calls.filter((c) => c.args[0] === file), []);
      assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves the legacy target untouched (and no temp file) when the new file cannot be hardened', () => {
    const root = tmpDir();
    try {
      const file = path.join(root, 'cfg', 'auth.json');
      const { deps } = fakeWindows(LEGACY_EXPLICIT, { failGrantFor: (t) => t.endsWith('.tmp') });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"old-synthetic"}');
      assert.throws(() => createFsIO(deps).writeFile(file, '{"refreshToken":"new-synthetic"}'), OwnerOnlyAclError);
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"refreshToken":"old-synthetic"}');
      assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('re-verifies a directory that was RECREATED (under a broader ACL) while the process lives', () => {
    const root = tmpDir();
    try {
      const { deps, calls, dacls } = fakeWindows(LEGACY_EXPLICIT);
      const dir = path.join(root, 'cfg');
      const io = createFsIO(deps);
      io.writeFile(path.join(dir, 'auth.json'), '{"refreshToken":"synthetic-1"}');
      // A config reset/restore recreates the directory with the profile's broader ACL.
      fs.rmSync(dir, { recursive: true, force: true });
      dacls.delete(dir);
      io.writeFile(path.join(dir, 'auth.json'), '{"refreshToken":"synthetic-2"}');
      assert.equal(calls.filter((c) => c.args[0] === dir && c.args[1] === '/inheritance:r').length, 2, 'the recreated directory was hardened again');
      assert.equal(ownerOnlyViolation(parseDacl(dacls.get(dir)!), SID), undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('re-verifies a record REPLACED at an already-checked path before reading it again', () => {
    const root = tmpDir();
    try {
      const { deps, calls, dacls } = fakeWindows(LEGACY_EXPLICIT);
      const file = path.join(root, 'cfg', 'auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"synthetic-a"}');
      const io = createFsIO(deps);
      assert.equal(io.readFile(file), '{"refreshToken":"synthetic-a"}');
      // Something else replaces the record (broad ACL again) at the same path.
      fs.writeFileSync(file, '{"refreshToken":"synthetic-b"}');
      dacls.delete(file);
      assert.equal(io.readFile(file), '{"refreshToken":"synthetic-b"}');
      assert.equal(calls.filter((c) => c.args[0] === file && c.args[1] === '/inheritance:r').length, 2, 'the replaced record was hardened again');
      assert.equal(ownerOnlyViolation(parseDacl(dacls.get(file)!), SID), undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('on an ACL failure keeps the last good record and removes ONLY its own temp file (never a concurrent newer record)', () => {
    const root = tmpDir();
    try {
      const file = path.join(root, 'cfg', 'auth.json');
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"last-good"}');
      // A concurrent writer's temp file in the same directory must survive.
      const foreignTmp = path.join(dir, '.auth.json.99999.feedfacecafe.tmp');
      fs.writeFileSync(foreignTmp, '{"refreshToken":"concurrent"}');
      const { deps } = fakeWindows(LEGACY_EXPLICIT, { failGrantFor: (t) => t.endsWith('.tmp') && t !== foreignTmp });
      assert.throws(() => createFsIO(deps).writeFile(file, '{"refreshToken":"new"}'), OwnerOnlyAclError);
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"refreshToken":"last-good"}');
      assert.equal(fs.readFileSync(foreignTmp, 'utf-8'), '{"refreshToken":"concurrent"}');
      assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), ['.auth.json.99999.feedfacecafe.tmp']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a failing ACL operation on the RECORD path can never delete the record (no ACL work after the commit)', () => {
    const root = tmpDir();
    try {
      const file = path.join(root, 'cfg', 'auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"last-good"}');
      // Any icacls call against the record's own path fails (e.g. a post-rename
      // re-verify racing a concurrent writer). The write must not depend on one.
      const { deps } = fakeWindows(LEGACY_EXPLICIT, { failGrantFor: (t) => t === file });
      createFsIO(deps).writeFile(file, '{"refreshToken":"new"}');
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"refreshToken":"new"}', 'the record exists and holds the new bytes');
      assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('when the exclusive temp create FAILS (EEXIST) it never unlinks that pathname (another writer owns it)', () => {
    const root = tmpDir();
    const realWriteFile = fsDefault.writeFileSync;
    let foreignTmp = '';
    const m = mock.method(fsDefault, 'openSync', (p: fs.PathLike, flags?: fs.OpenMode) => {
      if (flags === 'wx' && String(p).endsWith('.tmp')) {
        // A concurrent writer created this exact temp first.
        foreignTmp = String(p);
        realWriteFile(foreignTmp, '{"refreshToken":"other-writer"}');
        throw Object.assign(new Error(`EEXIST: file already exists, open '${foreignTmp}'`), { code: 'EEXIST' });
      }
      throw new Error('unexpected openSync');
    });
    syncBuiltinESMExports();
    try {
      const file = path.join(root, 'cfg', 'auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      realWriteFile(file, '{"refreshToken":"last-good"}');
      const { deps } = fakeWindows(LEGACY_EXPLICIT);
      assert.throws(() => createFsIO(deps).writeFile(file, '{"refreshToken":"new"}'), /EEXIST/);
      assert.ok(foreignTmp, 'the exclusive create was attempted');
      assert.equal(fs.readFileSync(foreignTmp, 'utf-8'), '{"refreshToken":"other-writer"}', "the other writer's temp survives");
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"refreshToken":"last-good"}');
    } finally {
      m.mock.restore();
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a SHORT write can never be fsynced and renamed over the last good record', () => {
    const root = tmpDir();
    const realWriteSync = fsDefault.writeSync;
    // An OS-level short write: only the first half of the bytes per call.
    const m = mock.method(fsDefault, 'writeSync', (fd: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      if (typeof data === 'string') {
        const half = Buffer.from(data, 'utf8').subarray(0, Math.max(1, Math.floor(Buffer.byteLength(data) / 2)));
        return realWriteSync(fd, half);
      }
      return (realWriteSync as (...a: unknown[]) => number)(fd, data, ...rest);
    });
    syncBuiltinESMExports();
    try {
      const file = path.join(root, 'cfg', 'auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"last-good"}');
      const { deps } = fakeWindows(LEGACY_EXPLICIT);
      const next = '{"refreshToken":"new-synthetic-value-that-is-long-enough"}';
      let threw = false;
      try {
        createFsIO(deps).writeFile(file, next);
      } catch {
        threw = true;
      }
      const now = fs.readFileSync(file, 'utf-8');
      // Either the complete new record or (on failure) the untouched last good one, never a prefix.
      assert.ok(now === next || (threw && now === '{"refreshToken":"last-good"}'), `the record is complete, got ${JSON.stringify(now)}`);
      assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp')), []);
    } finally {
      m.mock.restore();
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('on POSIX tightens a legacy 0644 file / 0755 dir before the first read', { skip: process.platform === 'win32' && 'POSIX file modes do not apply on Windows (the ACL tests cover it)' }, () => {
    const root = tmpDir();
    try {
      const file = path.join(root, 'cfg', 'auth.json');
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
      fs.chmodSync(path.dirname(file), 0o755);
      fs.writeFileSync(file, '{}', { mode: 0o644 });
      fs.chmodSync(file, 0o644);
      assert.equal(createFsIO().readFile(file), '{}');
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('real Windows ACL', { skip: process.platform !== 'win32' && 'needs a real Windows host (icacls/whoami); mocked above' }, () => {
  const ICACLS_REAL = (): string => path.win32.join(defaultAclDeps.systemRoot, 'System32', 'icacls.exe');
  const broaden = (target: string): void => {
    // Simulate an older yolobridge / a restore: the profile's inherited ACL
    // plus an explicit broader entry (Users: read).
    defaultAclDeps.run(ICACLS_REAL(), [target, '/inheritance:e', '/Q']);
    defaultAclDeps.run(ICACLS_REAL(), [target, '/grant', '*S-1-5-32-545:(R)', '/Q']);
  };
  const assertOwnerOnly = (target: string, sid: string): void => {
    const dacl = parseDacl(defaultAclDeps.readSddl(target));
    assert.equal(ownerOnlyViolation(dacl, sid), undefined, `${target}: ${JSON.stringify(dacl)}`);
    assert.ok(!dacl.aces.some((a) => a.sid === 'S-1-5-32-545'), `${target}: no Users entry`);
  };

  it('READ: repairs a legacy file (inherited ACL + an explicit Users entry) before returning it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-acl-legacy-'));
    try {
      const dir = path.join(root, 'yolobridge');
      const file = path.join(dir, 'auth.json');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"synthetic-legacy"}');
      broaden(file);
      const sid = currentUserSid(defaultAclDeps);
      assert.notEqual(ownerOnlyViolation(parseDacl(defaultAclDeps.readSddl(file)), sid), undefined, 'the fixture must start broad');
      assert.equal(createFsIO().readFile(file), '{"refreshToken":"synthetic-legacy"}');
      assertOwnerOnly(dir, sid);
      assertOwnerOnly(file, sid);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('WRITE: replaces a FRESH broad-ACL target WITHOUT a prior read, leaving it owner-only', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-acl-write-'));
    try {
      const dir = path.join(root, 'yolobridge');
      const file = path.join(dir, 'auth.json');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, '{"refreshToken":"synthetic-old"}');
      broaden(file);
      const sid = currentUserSid(defaultAclDeps);
      assert.notEqual(ownerOnlyViolation(parseDacl(defaultAclDeps.readSddl(file)), sid), undefined, 'the fixture must start broad');
      createFsIO().writeFile(file, '{"refreshToken":"synthetic-new"}');
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"refreshToken":"synthetic-new"}');
      assertOwnerOnly(dir, sid);
      assertOwnerOnly(file, sid);
      assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('LIFETIME: re-verifies a directory recreated under a broad ACL while the same io instance lives', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-acl-life-'));
    try {
      const dir = path.join(root, 'yolobridge');
      const file = path.join(dir, 'auth.json');
      const io = createFsIO();
      io.writeFile(file, '{"refreshToken":"synthetic-1"}');
      const sid = currentUserSid(defaultAclDeps);
      assertOwnerOnly(dir, sid);
      // A config reset/restore recreates the folder with the profile's ACL + a broader entry.
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      broaden(dir);
      io.writeFile(file, '{"refreshToken":"synthetic-2"}');
      assertOwnerOnly(dir, sid);
      assertOwnerOnly(file, sid);
      assert.equal(io.readFile(file), '{"refreshToken":"synthetic-2"}');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });


  it('makes the config dir and a secret file owner-only, verified by reading the DACL back', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-acl-real-'));
    try {
      const io = createFsIO();
      const file = path.join(root, 'yolobridge', 'auth.json');
      io.writeFile(file, '{"refreshToken":"rt"}');
      const sid = currentUserSid(defaultAclDeps);
      for (const target of [path.dirname(file), file]) {
        const dacl = parseDacl(defaultAclDeps.readSddl(target));
        assert.equal(ownerOnlyViolation(dacl, sid), undefined, `${target}: ${JSON.stringify(dacl)}`);
        assert.ok(!dacl.aces.some((a) => a.sid === 'S-1-5-32-544' || a.sid === 'S-1-5-18'), 'no Administrators / SYSTEM entries');
      }
      assert.equal(fs.readFileSync(file, 'utf-8'), '{"refreshToken":"rt"}', 'the owner can still read it');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
