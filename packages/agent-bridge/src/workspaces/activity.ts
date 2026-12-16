import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { digest } from '../runtime/journal.js';

const execute = promisify(execFile);
/** A bounded metadata observation. It never reads file content or opens a desktop. */
export async function workspaceActivity(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execute(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      {
        cwd: root,
        timeout: 750,
        maxBuffer: 256 * 1024,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
        )
      }
    );
    const records = stdout.split('\0').filter(Boolean);
    const paths: string[] = [];
    for (let index = 0; index < records.length; index++) {
      const entry = records[index]!;
      paths.push(entry.slice(3));
      if (/[RC]/.test(entry.slice(0, 2)) && records[index + 1]) paths.push(records[++index]!);
    }
    const metadata = await Promise.all(
      paths.slice(0, 128).map(async (path) => {
        if (isAbsolute(path) || path.split('/').some((p) => p === '..' || p === '.git'))
          return [path, 'blocked'];
        try {
          const stat = await lstat(join(root, path));
          return [path, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino];
        } catch {
          return [path, 'unavailable'];
        }
      })
    );
    return digest({ status: stdout, metadata });
  } catch {
    return undefined;
  }
}
