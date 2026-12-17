import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, renameSync } from 'node:fs';
import { hostname } from 'node:os';
import { configDir, defaultIO, loadAttachment, SESSION_ENV, SESSION_NAME, sessionFile } from './config-store.js';

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const endpoint = (api: string) => digest(new URL(api).href, hostname());

export function sessionForEndpoint(session: string, api: string): boolean {
  return SESSION_NAME.test(session) && session.startsWith(endpoint(api) + '-');
}

function sessions(api: string, env: NodeJS.ProcessEnv): string[] {
  try {
    return readdirSync(configDir(env), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith('attachment.') && entry.name.endsWith('.json'))
      .map(entry => entry.name.slice('attachment.'.length, -'.json'.length))
      .filter(name => sessionForEndpoint(name, api));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function ownerExited(session: string): boolean {
  const pid = Number(SESSION_NAME.exec(session)![1]);
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Each invocation gets a unique filename even when two attach commands race.
 * Only a dead process's scoped record may be reclaimed. Moving the file is the
 * claim: two restarts cannot both resume the same tile. Older CLI records
 * have no owner PID, so leave those alone until explicitly detached.
 */
export function claimSession(api: string, workspace: string, agent: string, binary: string, fresh: boolean, env = process.env): string {
  const prefix = endpoint(api) + '-' + digest(workspace.toLowerCase(), agent, binary) + '-';
  const name = prefix + process.pid + '-' + randomUUID().replaceAll('-', '');
  if (!fresh) {
    const abandoned = sessions(api, env).filter(prior => prior.startsWith(prefix) && ownerExited(prior));
    if (abandoned.length === 1) {
      const oldEnv = { ...env, [SESSION_ENV]: abandoned[0] };
      try {
        renameSync(sessionFile('attachment', oldEnv), sessionFile('attachment', { ...env, [SESSION_ENV]: name }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return name; // another daemon claimed it
        throw error;
      }
      defaultIO.removeFile(sessionFile('connection', oldEnv));
    }
  }
  return name;
}

/** Empty selector denotes the pre-multi-session CLI's owner-only record. */
export function localAttachments(api: string, env = process.env) {
  return ['', ...sessions(api, env)].flatMap(session => {
    const record = loadAttachment({ ...env, [SESSION_ENV]: session });
    return record ? [{ session, tileId: record.tileId }] : [];
  });
}
