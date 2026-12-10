/**
 * Owner-only access control for the YoloBridge config directory and the
 * secret files in it (`auth.json` holds the account REFRESH token,
 * `attachment.json` the workspace-scoped daemon credential).
 *
 * POSIX: nothing to do here — `config-store.ts` creates the directory 0700 and
 * the files 0600, exactly as before.
 *
 * Windows: the POSIX mode is a no-op, so without this a file simply inherits
 * its folder's ACL (typically SYSTEM + Administrators + the user, sometimes
 * more). We therefore, for each path:
 *
 *   1. strip inheritance and grant ONLY the current user full control
 *      (`icacls <path> /inheritance:r /grant:r *<SID>:(F)`, with `(OI)(CI)` on
 *      the directory so files created in it start owner-only too);
 *   2. remove any remaining explicit ACE for another principal;
 *   3. READ THE DACL BACK (`icacls <path> /save`, which emits SDDL — locale
 *      independent, unlike icacls' human-readable listing) and verify it is
 *      protected and contains only allow-ACEs for the current user's SID.
 *
 * Any failure throws `OwnerOnlyAclError` — callers fail CLOSED rather than
 * leave a credential readable by other principals.
 *
 * Why `icacls` rather than a dependency: Node has no ACL API, and yolobridge
 * has no existing dependency that exposes the Win32 security API (node-pty
 * does not). `icacls.exe` and `whoami.exe` ship with every supported Windows
 * version; both are invoked by ABSOLUTE path under %SystemRoot%\System32 (no
 * PATH lookup), via `execFileSync` with an argv array (no shell, so no
 * interpolation), and the only variable arguments are our own config paths
 * and a SID that is validated against a strict pattern first.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export class OwnerOnlyAclError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OwnerOnlyAclError';
  }
}

/** Runs a fixed executable with an argv array; returns stdout. Throws on non-zero exit. */
export type CommandRunner = (file: string, args: string[]) => string;

export interface OwnerOnlyAclDeps {
  platform: NodeJS.Platform;
  run: CommandRunner;
  /** Reads the target's DACL as SDDL (`D:...`). */
  readSddl: (target: string) => string;
  systemRoot: string;
}

const SID_PATTERN = /^S-1-\d+(-\d+)+$/;

function system32(deps: Pick<OwnerOnlyAclDeps, 'systemRoot'>, exe: string): string {
  return path.win32.join(deps.systemRoot, 'System32', exe);
}

const defaultRun: CommandRunner = (file, args) =>
  execFileSync(file, args, { encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * `icacls <target> /save <file>` writes UTF-16LE: the target's name on one
 * line, its SDDL DACL on the next. Saved into a private temp dir that is
 * removed straight after.
 */
function defaultReadSddl(target: string, run: CommandRunner = defaultRun, systemRoot = defaultSystemRoot()): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yolobridge-acl-'));
  try {
    const out = path.join(tmp, 'acl.txt');
    run(system32({ systemRoot }, 'icacls.exe'), [target, '/save', out, '/Q']);
    const raw = fs.readFileSync(out);
    const text = (raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2) : raw).toString('utf16le');
    const line = text.split(/\r?\n/).find((l) => l.startsWith('D:'));
    if (!line) throw new OwnerOnlyAclError(`could not read the ACL of ${target} (no DACL in icacls /save output)`);
    return line.trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function defaultSystemRoot(): string {
  return process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
}

export const defaultAclDeps: OwnerOnlyAclDeps = {
  platform: process.platform,
  run: defaultRun,
  readSddl: (target) => defaultReadSddl(target),
  get systemRoot() {
    return defaultSystemRoot();
  },
};

/** The current user's SID, from `whoami /user /fo csv /nh` → `"host\user","S-1-5-21-…"`. */
export function currentUserSid(deps: Pick<OwnerOnlyAclDeps, 'run' | 'systemRoot'>): string {
  let out: string;
  try {
    out = deps.run(system32(deps, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  } catch (err) {
    throw new OwnerOnlyAclError(`could not determine the current Windows user (whoami failed): ${(err as Error).message}`);
  }
  const fields = out.trim().split('","');
  const sid = (fields[fields.length - 1] ?? '').replace(/"/g, '').trim();
  if (!SID_PATTERN.test(sid)) {
    throw new OwnerOnlyAclError(`could not determine the current Windows user's SID (whoami printed: ${JSON.stringify(out.trim())})`);
  }
  return sid;
}

export interface ParsedAce {
  type: string;
  flags: string;
  rights: string;
  sid: string;
}

export interface ParsedDacl {
  /** DACL control flags, e.g. `PAI` — `P` = protected (inheritance blocked). */
  flags: string;
  aces: ParsedAce[];
}

/** Parses the `D:` part of an SDDL string. Throws on anything it does not understand. */
export function parseDacl(sddl: string): ParsedDacl {
  const start = sddl.indexOf('D:');
  if (start < 0) throw new OwnerOnlyAclError(`no DACL in SDDL ${JSON.stringify(sddl)}`);
  let rest = sddl.slice(start + 2);
  // A following S: (SACL) section, if any, is not ours to check.
  const sacl = rest.search(/S:[A-Z]*\(/);
  if (sacl >= 0) rest = rest.slice(0, sacl);
  const firstParen = rest.indexOf('(');
  const flags = firstParen < 0 ? rest : rest.slice(0, firstParen);
  const aces: ParsedAce[] = [];
  const body = firstParen < 0 ? '' : rest.slice(firstParen);
  const aceRe = /\(([^()]*)\)/g;
  let consumed = 0;
  for (let m = aceRe.exec(body); m; m = aceRe.exec(body)) {
    if (m.index !== consumed) throw new OwnerOnlyAclError(`unparseable DACL ${JSON.stringify(sddl)}`);
    consumed = m.index + m[0].length;
    const parts = m[1].split(';');
    if (parts.length < 6) throw new OwnerOnlyAclError(`unparseable ACE (${m[1]}) in ${JSON.stringify(sddl)}`);
    // Normalise two-letter aliases (SY, BA, …) to full SIDs so comparisons
    // against the current user's SID hold even for e.g. SYSTEM itself.
    aces.push({ type: parts[0], flags: parts[1], rights: parts[2], sid: WELL_KNOWN_SDDL_SIDS[parts[5]] ?? parts[5] });
  }
  if (consumed !== body.trim().length) throw new OwnerOnlyAclError(`unparseable DACL ${JSON.stringify(sddl)}`);
  return { flags, aces };
}

/**
 * Why `dacl` is NOT owner-only for `sid`, or undefined when it is:
 * protected, at least one full-control allow-ACE for `sid`, and no ACE (allow,
 * deny, inherited or explicit) for anybody else.
 */
export function ownerOnlyViolation(dacl: ParsedDacl, sid: string): string | undefined {
  if (!dacl.flags.includes('P')) return 'inheritance is still enabled (DACL not protected)';
  const foreign = dacl.aces.filter((a) => a.sid !== sid);
  if (foreign.length > 0) return `other principals still have entries: ${foreign.map((a) => a.sid).join(', ')}`;
  const inherited = dacl.aces.filter((a) => a.flags.includes('ID'));
  if (inherited.length > 0) return 'inherited entries remain';
  if (dacl.aces.some((a) => a.type !== 'A')) return 'unexpected non-allow entries remain';
  if (!dacl.aces.some((a) => a.rights === 'FA' || a.rights === 'GA')) return 'the current user lacks full control';
  return undefined;
}

/**
 * Makes `target` accessible to the current user only, then verifies it.
 * No-op off Windows (POSIX modes are applied by the caller). Throws
 * `OwnerOnlyAclError` if the ACL cannot be applied or does not verify.
 */
export function applyOwnerOnlyAcl(
  target: string,
  kind: 'dir' | 'file',
  deps: OwnerOnlyAclDeps = defaultAclDeps,
): void {
  if (deps.platform !== 'win32') return;
  const sid = currentUserSid(deps);
  const icacls = system32(deps, 'icacls.exe');
  const grant = kind === 'dir' ? `*${sid}:(OI)(CI)(F)` : `*${sid}:(F)`;
  try {
    deps.run(icacls, [target, '/inheritance:r', '/grant:r', grant, '/Q']);
    // Explicit ACEs for other principals survive /inheritance:r; drop them.
    const foreign = new Set(
      parseDacl(deps.readSddl(target))
        .aces.map((a) => a.sid)
        .filter((s) => s !== sid),
    );
    for (const other of foreign) {
      // parseDacl already resolved known aliases; anything else that is not a
      // plain SID is refused rather than passed to icacls.
      if (!SID_PATTERN.test(other)) {
        throw new OwnerOnlyAclError(`unexpected principal ${JSON.stringify(other)} in the ACL of ${target}`);
      }
      deps.run(icacls, [target, '/remove', `*${other}`, '/Q']);
    }
  } catch (err) {
    if (err instanceof OwnerOnlyAclError) throw err;
    throw new OwnerOnlyAclError(`could not restrict ${target} to the current user: ${(err as Error).message}`);
  }
  let violation: string | undefined;
  try {
    violation = ownerOnlyViolation(parseDacl(deps.readSddl(target)), sid);
  } catch (err) {
    throw new OwnerOnlyAclError(`could not verify the ACL of ${target}: ${(err as Error).message}`);
  }
  if (violation) {
    throw new OwnerOnlyAclError(`the ACL of ${target} is not owner-only after hardening: ${violation}`);
  }
}

/** SDDL two-letter aliases icacls may print, mapped to their SIDs. */
const WELL_KNOWN_SDDL_SIDS: Record<string, string> = {
  SY: 'S-1-5-18',
  BA: 'S-1-5-32-544',
  BU: 'S-1-5-32-545',
  WD: 'S-1-1-0',
  AU: 'S-1-5-11',
  CO: 'S-1-3-0',
  CG: 'S-1-3-1',
  IU: 'S-1-5-4',
  NS: 'S-1-5-20',
  LS: 'S-1-5-19',
  AN: 'S-1-5-7',
  PU: 'S-1-5-32-547',
  BG: 'S-1-5-32-546',
};
