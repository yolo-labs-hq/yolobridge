/**
 * Local on-disk state for the YoloBridge daemon: the device-flow auth
 * tokens from `yolo-bridge login`, and the current attachment record from
 * `yolo-bridge attach`. Config dir choice (docs/YOLOBRIDGE_PLAN.md's
 * historical §1.1 already named this location for the superseded design;
 * kept for this build too): `~/.config/yolobridge/`.
 *
 *   ~/.config/yolobridge/auth.json        — device-flow token pair
 *   ~/.config/yolobridge/attachment.<session>.json — one daemon’s workspace attachment
 *
 * Both files hold live credentials (`auth.json` the account refresh token),
 * so they are owner-only: on POSIX the directory is created 0700 and the
 * files 0600; on Windows, where those modes are a no-op, the directory and
 * each file get an owner-only, non-inheriting ACL that is read back and
 * verified (`owner-only-acl.ts`). If that cannot be applied the write fails
 * CLOSED — the file is removed and an error thrown. Follows the same injectable-I/O pattern as
 * `packages/yolo-cli/src/auth-context.ts` (`ReadFileImpl`) so callers can
 * unit test against an in-memory stub instead of the real filesystem.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { applyOwnerOnlyAcl, defaultAclDeps, OwnerOnlyAclError, type OwnerOnlyAclDeps } from './owner-only-acl.js';

export interface StoredAuth {
  accessToken: string;
  /**
   * The durable half of the login: auth-service's 30-day, rotate-on-use
   * refresh token. Persisted owner-only (0600 / Windows ACL) and rewritten on every rotation so the
   * ~24h access token renews itself (account-auth.ts) — see
   * docs/YOLOBRIDGE_SCOPED_CREDENTIAL_PLAN.md D8.
   *
   * Optional on the read path: 0.6.0–0.32.x daemons wrote `auth.json` WITHOUT
   * it after attaching (D5, since reversed), and such a file must still load —
   * it just cannot renew, so the operator logs in once more.
   */
  refreshToken?: string;
  tokenType: string;
  /** Absolute epoch-ms expiry of `accessToken`, computed at save time. */
  expiresAtMs: number;
}

export interface StoredAttachment {
  workspaceId: string;
  tileId: string;
  attachmentId: string;
  attachedAt: string;
  /**
   * The workspace-scoped daemon credential minted at attach (card 07's
   * renewal target), persisted so a daemon that restarts while it is still
   * renewable RESUMES this attachment instead of needing a full re-`attach` —
   * so the operator gets the same tile back rather than a duplicate.
   *
   * Both fields or neither (mirrors `api-client.ts`'s `attach`): a token whose
   * expiry is unknown cannot be scheduled around, and an expiry with no token
   * is nothing. Absent entirely on the degraded path, where the server issued
   * no scoped credential.
   */
  scopedToken?: string;
  /** Absolute epoch-ms expiry of `scopedToken`, as reported by the server. */
  scopedTokenExpiresAtMs?: number;
}

/** Minimal FS surface this module needs — injectable for tests. */
export interface ConfigStoreIO {
  readFile(filePath: string): string | undefined;
  writeFile(filePath: string, contents: string): void;
  removeFile(filePath: string): void;
}

/**
 * The real-filesystem IO. `aclDeps` is injectable so the Windows ACL path can
 * be unit tested on any platform.
 */
export function createFsIO(aclDeps: OwnerOnlyAclDeps = defaultAclDeps): ConfigStoreIO {
  // NO verification cache: the directory or a record can be replaced while the
  // daemon lives (a config reset/restore), so every read and every write
  // re-checks the CURRENT objects.

  const actionable = (target: string, err: unknown): Error => {
    if (!(err instanceof OwnerOnlyAclError)) return err as Error;
    return new OwnerOnlyAclError(
      `${err.message}\nyolobridge will not use credentials it cannot keep private to your account. ` +
        `Fix the permissions of ${path.dirname(target)} so only your user can access it ` +
        `(or delete that folder and attach again), then retry.`,
    );
  };

  const hardenDir = (dir: string): void => {
    if (aclDeps.platform === 'win32') {
      applyOwnerOnlyAcl(dir, 'dir', aclDeps);
    } else if ((fs.statSync(dir).mode & 0o077) !== 0) {
      fs.chmodSync(dir, 0o700);
    }
  };

  const hardenFile = (filePath: string): void => {
    if (aclDeps.platform === 'win32') {
      applyOwnerOnlyAcl(filePath, 'file', aclDeps);
    } else if ((fs.statSync(filePath).mode & 0o077) !== 0) {
      fs.chmodSync(filePath, 0o600);
    }
  };

  return {
    readFile(filePath: string): string | undefined {
      if (!fs.existsSync(filePath)) return undefined;
      // Never read a secret before the CURRENT dir and file are verified
      // owner-only (repairing a legacy ACL first). Fails closed.
      try {
        hardenDir(path.dirname(filePath));
        hardenFile(filePath);
      } catch (err) {
        throw actionable(filePath, err);
      }
      try {
        return fs.readFileSync(filePath, 'utf-8');
      } catch {
        return undefined;
      }
    },
    writeFile(filePath: string, contents: string): void {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Re-verify the CURRENT directory on every write (it may have been
      // recreated under a broader ACL since the last one).
      try {
        hardenDir(dir);
      } catch (err) {
        throw actionable(filePath, err);
      }
      // Secured replacement, with ALL fallible ACL work before the commit:
      //  1. create a FRESH, EMPTY temp file in the directory ('wx': it is ours);
      //  2. restrict + verify ITS ACL while it holds no secret;
      //  3. write the secret through the handle opened in step 1;
      //  4. rename it over the target (same directory: the verified ACL moves
      //     with it). Nothing that can fail on ACLs runs after the rename, so
      //     a failure never leaves the record missing, and cleanup only ever
      //     removes the temp file this call created.
      const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
      let fd: number | undefined;
      // Set ONLY after the exclusive create succeeds: if 'wx' fails (EEXIST,
      // EACCES, …) this call never owned that pathname and must not unlink it.
      let ownsTemp = false;
      let committed = false;
      try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        ownsTemp = true;
        hardenFile(tmp);
        // writeFileSync on a descriptor loops until every byte is written; a
        // bare writeSync may return a short count, and a partial record must
        // never be fsynced and renamed over the last good one.
        fs.writeFileSync(fd, contents, 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(tmp, filePath);
        committed = true;
      } catch (err) {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            /* best effort */
          }
        }
        if (ownsTemp && !committed) {
          try {
            fs.unlinkSync(tmp);
          } catch {
            /* best effort: only ever our own temp file */
          }
        }
        throw actionable(filePath, err);
      }
    },
    removeFile(filePath: string): void {
      try {
        fs.unlinkSync(filePath);
      } catch {
        /* already gone — fine */
      }
    },
  };
}

export const defaultIO: ConfigStoreIO = createFsIO();

export function configDir(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME || os.homedir();
  return path.join(home, '.config', 'yolobridge');
}

function authPath(env: Record<string, string | undefined>): string {
  return path.join(configDir(env), 'auth.json');
}

// A CLI daemon pins this local selector before attaching. Its PTY
// inherits it, so local share/deliver and cleanup all use the same record.
export const SESSION_ENV = 'YOLOBRIDGE_LOCAL_SESSION';
export const SESSION_NAME = /^[a-f0-9]{32}-[a-f0-9]{32}-([1-9][0-9]{0,9})-[a-f0-9]{32}$/;

export function sessionFile(kind: 'attachment' | 'connection', env: Record<string, string | undefined>): string {
  const session = env[SESSION_ENV];
  if (session && !SESSION_NAME.test(session)) throw new Error('Invalid local YoloBridge session selector');
  return path.join(configDir(env), session ? `${kind}.${session}.json` : `${kind}.json`);
}

export function loadAuth(
  env: Record<string, string | undefined> = process.env,
  io: ConfigStoreIO = defaultIO,
): StoredAuth | undefined {
  const raw = io.readFile(authPath(env));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAuth>;
    if (
      typeof parsed.accessToken === 'string' &&
      // Absent is VALID (the scoped path deliberately drops it); present must
      // still be a string. A malformed value is treated as absent rather than
      // as a corrupt file: the access token half is what this record is for,
      // and refusing to load it would log the operator out over a field the
      // daemon may not even need.
      (parsed.refreshToken === undefined || typeof parsed.refreshToken === 'string') &&
      typeof parsed.tokenType === 'string' &&
      typeof parsed.expiresAtMs === 'number'
    ) {
      const { accessToken, refreshToken, tokenType, expiresAtMs } = parsed;
      return {
        accessToken,
        tokenType,
        expiresAtMs,
        ...(refreshToken ? { refreshToken } : {}),
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes `auth.json`. A missing (or empty) `refreshToken` is written out as an
 * ABSENT KEY, never as `""`.
 *
 * Normalised here rather than left to callers on purpose: an empty string is a
 * value that every `typeof x === 'string'` check downstream accepts, so it
 * would sail through the loader and be handed to auth-service's refresh
 * endpoint as a credential, turning "we deliberately dropped this" into an
 * unexplained 401. Absent is the honest encoding of absent.
 */
export function saveAuth(
  auth: StoredAuth,
  env: Record<string, string | undefined> = process.env,
  io: ConfigStoreIO = defaultIO,
): void {
  const record: StoredAuth = {
    accessToken: auth.accessToken,
    ...(auth.refreshToken ? { refreshToken: auth.refreshToken } : {}),
    tokenType: auth.tokenType,
    expiresAtMs: auth.expiresAtMs,
  };
  io.writeFile(authPath(env), `${JSON.stringify(record, null, 2)}\n`);
}

export function clearAuth(
  env: Record<string, string | undefined> = process.env,
  io: ConfigStoreIO = defaultIO,
): void {
  io.removeFile(authPath(env));
}

export function loadAttachment(
  env: Record<string, string | undefined> = process.env,
  io: ConfigStoreIO = defaultIO,
): StoredAttachment | undefined {
  const raw = io.readFile(sessionFile('attachment', env));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAttachment>;
    if (
      typeof parsed.workspaceId === 'string' &&
      typeof parsed.tileId === 'string' &&
      typeof parsed.attachmentId === 'string' &&
      typeof parsed.attachedAt === 'string'
    ) {
      const { workspaceId, tileId, attachmentId, attachedAt } = parsed;
      // Both-or-neither. A half-pair is dropped rather than rejecting the whole
      // record: the attachment IDENTITY is still perfectly good (detach and the
      // status display need only that), and the daemon simply falls back to a
      // fresh attach instead of resuming.
      const scoped =
        typeof parsed.scopedToken === 'string' && typeof parsed.scopedTokenExpiresAtMs === 'number'
          ? { scopedToken: parsed.scopedToken, scopedTokenExpiresAtMs: parsed.scopedTokenExpiresAtMs }
          : {};
      return { workspaceId, tileId, attachmentId, attachedAt, ...scoped };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function saveAttachment(
  attachment: StoredAttachment,
  env: Record<string, string | undefined> = process.env,
  io: ConfigStoreIO = defaultIO,
): void {
  io.writeFile(sessionFile('attachment', env), `${JSON.stringify(attachment, null, 2)}\n`);
}

/**
 * Strips the workspace-scoped credential from `attachment.json`, leaving the
 * attachment identity behind.
 *
 * Distinct from `clearAttachment` because the two answer different questions.
 * `detach` clears the whole record on success — but on FAILURE it deliberately
 * keeps it, so the retry path (`cli.ts`, or a manual `yolo-bridge detach`)
 * knows what to retry against. The stored credential has no such second use:
 * the server refuses it the moment the attachment stops being live, so leaving
 * it on disk is residue that can only ever be leaked, never spent. No-ops when
 * there is nothing stored, and never creates a file.
 */
export function clearStoredScopedToken(
  env: Record<string, string | undefined> = process.env,
  io: ConfigStoreIO = defaultIO,
): void {
  const attachment = loadAttachment(env, io);
  if (!attachment || attachment.scopedToken === undefined) return;
  const { scopedToken: _dropped, scopedTokenExpiresAtMs: _droppedExpiry, ...rest } = attachment;
  saveAttachment(rest, env, io);
}

export function clearAttachment(
  env: Record<string, string | undefined> = process.env,
  io: ConfigStoreIO = defaultIO,
): void {
  io.removeFile(sessionFile('attachment', env));
}
