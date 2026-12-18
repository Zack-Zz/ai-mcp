import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>())
}));
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { receiveHook } from '../src/application/desktop-hooks.js';
import { digest } from '../src/runtime/journal.js';
let root: string, lock: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'hook-recovery-')));
  lock = join(
    root,
    digest({ engine: 'zcode', cwd: root, sessionId: 'z', agent: null }) + '.binding.lock'
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});
const hook = () =>
  receiveHook('zcode', root, {
    cwd: root,
    session_id: 'z',
    hook_event_name: 'UserPromptSubmit',
    prompt: '[api desk-12345678-abcd] task'
  });
const name = (format: string, pid: number) =>
  format === 'current' ? `owner-${pid}-${randomUUID()}` : `owner-${randomUUID()}`;
async function owner(filename: string, pid: number) {
  await fs.mkdir(lock, { mode: 0o700 });
  await fs.writeFile(join(lock, filename), String(pid), { mode: 0o600 });
}
async function deadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await once(child, 'exit');
  expect(() => process.kill(child.pid!, 0)).toThrow();
  return child.pid!;
}
it.each(['current', 'legacy'])(
  'recovers a dead %s holder and serializes competing hooks',
  async (format) => {
    const pid = await deadPid();
    await owner(name(format, pid), pid);
    await Promise.all(Array.from({ length: 8 }, hook));
    const names = await fs.readdir(root);
    expect(names.filter((n) => n.endsWith('.submit'))).toHaveLength(1);
    expect(names.filter((n) => n.endsWith('.lock') || n.includes('.candidate-'))).toEqual([]);
  }
);
it.each(['current', 'legacy'])('preserves a live %s holder', async (format) => {
  const filename = name(format, process.pid);
  await owner(filename, process.pid);
  await expect(hook()).rejects.toMatchObject({ code: 'STATE_BUSY' });
  expect(await fs.readFile(join(lock, filename), 'utf8')).toBe(String(process.pid));
  expect((await fs.readdir(root)).filter((n) => n.includes('.candidate-'))).toEqual([]);
});
it.each(['current', 'legacy'])(
  'does not remove a successor during concurrent %s cleanup',
  async (format) => {
    const pid = await deadPid();
    const stale = name(format, pid);
    await owner(stale, pid);
    const successor = name('current', process.pid);
    const unlink = fs.unlink;
    let replaced = false;
    vi.spyOn(fs, 'unlink').mockImplementation(async (path) => {
      if (String(path) === join(lock, stale) && !replaced) {
        replaced = true;
        await unlink(path);
        await fs.rmdir(lock);
        await owner(successor, process.pid);
      }
      return unlink(path);
    });
    await expect(hook()).rejects.toMatchObject({ code: 'STATE_BUSY' });
    expect(replaced).toBe(true);
    expect(await fs.readFile(join(lock, successor), 'utf8')).toBe(String(process.pid));
  }
);

it.each(['owner', 'legacy'])(
  'retries when a legacy %s generation is unlinked after opening it',
  async (format) => {
    const pid = await deadPid();
    const stale = format === 'owner' ? 'owner' : name('legacy', pid);
    await owner(stale, pid);
    const open = fs.open;
    let removed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (String(args[0]) === join(lock, stale) && !removed) {
        removed = true;
        await fs.unlink(join(lock, stale));
        await fs.rmdir(lock);
      }
      return file;
    });
    await expect(hook()).resolves.toBeUndefined();
    expect(removed).toBe(true);
    expect((await fs.readdir(root)).filter((n) => n.endsWith('.submit'))).toHaveLength(1);
    expect(
      (await fs.readdir(root)).filter((n) => n.endsWith('.lock') || n.includes('.candidate-'))
    ).toEqual([]);
  }
);
it.each(['permissions', 'hardlink'])('rejects an unsafe legacy holder with %s', async (unsafe) => {
  const filename = name('legacy', process.pid);
  await owner(filename, process.pid);
  const path = join(lock, filename);
  if (unsafe === 'permissions') await fs.chmod(path, 0o644);
  else await fs.link(path, join(root, 'alias'));
  await expect(hook()).rejects.toMatchObject({ code: 'STATE_UNSAFE' });
  expect(await fs.readFile(path, 'utf8')).toBe(String(process.pid));
});

it('does not suppress an unsafe replacement reusing the same legacy filename', async () => {
  const stale = name('legacy', await deadPid());
  await owner(stale, process.pid);
  const open = fs.open;
  let replaced = false;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const file = await open(...args);
    if (String(args[0]) === join(lock, stale) && !replaced) {
      replaced = true;
      await fs.unlink(join(lock, stale));
      await fs.writeFile(join(lock, stale), String(process.pid), { mode: 0o644 });
    }
    return file;
  });
  await expect(hook()).rejects.toMatchObject({ code: 'STATE_UNSAFE' });
  expect(replaced).toBe(true);
  expect((await fs.stat(join(lock, stale))).mode & 0o077).not.toBe(0);
});
