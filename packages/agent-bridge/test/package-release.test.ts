import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const run = promisify(execFile);
it('packs a clean executable release without source, tests or stale chunks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-package-'));
  const repo = resolve(import.meta.dirname, '../../..');
  const source = join(repo, 'packages/agent-bridge');
  const target = join(root, 'packages/agent-bridge');
  try {
    await mkdir(join(target, 'dist'), { recursive: true });
    for (const name of ['package.json', 'README.md', 'tsconfig.json', 'src', 'test'])
      await cp(join(source, name), join(target, name), { recursive: true });
    await cp(join(repo, 'tsconfig.base.json'), join(root, 'tsconfig.base.json'));
    await cp(join(source, 'LICENSE'), join(target, 'LICENSE')).catch(() => undefined);
    await symlink(join(repo, 'node_modules'), join(root, 'node_modules'));
    await symlink(join(source, 'node_modules'), join(target, 'node_modules'));
    await writeFile(join(target, 'dist/stale-chunk.js'), 'export const obsolete = true;');
    const packed = await run('npm', ['pack', '--json'], {
      cwd: target,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, npm_config_cache: join(root, 'npm-cache') }
    });
    const [record] = JSON.parse(
      packed.stdout.slice(packed.stdout.lastIndexOf('\n[') + 1)
    ) as Array<{
      files: Array<{ path: string }>;
      filename: string;
      version: string;
    }>;
    const paths = record!.files.map((file) => file.path);
    expect(paths).toContain('LICENSE');
    expect(paths).toContain('dist/index.d.ts');
    expect(paths).toContain('dist/cli.js');
    expect(paths).not.toContain('dist/stale-chunk.js');
    expect(
      paths.every(
        (path) =>
          path.startsWith('dist/') || ['package.json', 'README.md', 'LICENSE'].includes(path)
      )
    ).toBe(true);
    const metadata = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
    const expected = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')).version;
    expect(metadata.version).toBe(expected);
    expect(record!.version).toBe(expected);
    expect(record!.filename).toBe(`ai-mcp-agent-bridge-${expected}.tgz`);
    expect(await readFile(join(target, 'README.md'), 'utf8')).toContain(record!.filename);
    const help = await run(process.execPath, [
      join(target, metadata.bin['agent-bridge']),
      '--help'
    ]);
    expect(help.stdout).toContain('desktop');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
