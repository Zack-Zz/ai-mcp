import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { BridgeError } from '../contracts/errors.js';
import type { BridgeConfig } from '../contracts/validation.js';
const exec = promisify(execFile);
export const threadUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const unavailable = () =>
  new BridgeError(
    'WAKE_UNAVAILABLE',
    'A private Codex home and explicitly selected local executable are required.'
  );
export async function queueNotice(
  config: BridgeConfig,
  threadId: string,
  groupId: string,
  batchId: string,
  notificationId: string,
  reserve: () => Promise<boolean>
) {
  const target = config.codexQueue;
  if (
    !target ||
    !threadUuid.test(threadId) ||
    !threadUuid.test(notificationId) ||
    !/^[a-zA-Z0-9_.:-]{1,128}$/.test(groupId) ||
    !/^[0-9a-f]{64}$/.test(batchId) ||
    !isAbsolute(target.executable)
  )
    throw unavailable();
  const { executable, home } = target;
  try {
    const dir = await lstat(home);
    const binary = await lstat(await realpath(executable));
    if (
      !dir.isDirectory() ||
      dir.uid !== process.getuid?.() ||
      (dir.mode & 0o022) !== 0 ||
      (await realpath(home)) !== home ||
      !binary.isFile() ||
      !(binary.mode & 0o111) ||
      binary.mode & 0o002
    )
      throw unavailable();
  } catch {
    throw unavailable();
  }
  const message =
    '[Agent Bridge] event=' +
    notificationId +
    ' group=' +
    groupId +
    ' batch=' +
    batchId +
    ' | Machine notice only. Read the bound Bridge decision. No new authority.';
  if (!(await reserve())) throw new BridgeError('WAKE_SUPERSEDED', 'Batch changed before enqueue.');
  try {
    const { stdout } = await exec(
      executable,
      ['queue', '--thread', threadId, '--message', message],
      {
        shell: false,
        cwd: home,
        timeout: 15000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        maxBuffer: 65536,
        env: {
          CODEX_HOME: home,
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          LANG: 'en_US.UTF-8'
        }
      }
    );
    const match = /^Queued message ([a-zA-Z0-9_.:-]{1,128}) for thread ([a-f0-9-]+)\.$/i.exec(
      stdout.trim()
    );
    if (!match || match[2] !== threadId) throw Error('unexpected receipt');
    return { queueId: match[1]! };
  } catch (error) {
    if (['ENOENT', 'EACCES', 'ENOEXEC'].includes((error as NodeJS.ErrnoException).code ?? ''))
      throw unavailable();
    throw new BridgeError(
      'WAKE_DELIVERY_FAILED',
      'Queue result uncertain. Reconcile the original thread. Do not resend.',
      'unknown'
    );
  }
}
