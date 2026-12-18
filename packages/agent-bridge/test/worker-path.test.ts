import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, vi, expect } from 'vitest';
import { mkdtemp, realpath, mkdir, symlink, rm } from 'node:fs/promises';
import { parseConfig } from '../src/contracts/validation.js';
import { runWorker } from '../src/entrypoints/worker.js';
const native = vi.hoisted(() => vi.fn());
vi.mock('../src/quiet/index.js', () => ({ runQuietAdapter: native }));
it('binds the physical repo path before claiming work through directory aliases', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-path-')));
  try {
    await mkdir(root + '/physical');
    await symlink(root + '/physical', root + '/alias');
    const cfg = parseConfig({
      schemaVersion: 1,
      stateRoot: root + '/state',
      desktopInbox: root + '/inbox',
      projects: [{ id: 'p', repoRoot: root + '/alias/' }],
      engines: {},
      clients: [{ id: 'w', role: 'worker', sessionId: 'sess', projectIds: ['p'] }],
      desktopProfiles: [
        {
          engine: 'zcode',
          projectId: 'p',
          desktopProject: 'p',
          appVersion: '1',
          transport: 'zcode-mcp',
          workerRef: 'w'
        }
      ]
    });
    await runWorker('mcp', cfg, 'w', 'g', 'Z', { dispatch: vi.fn() });
    expect(native).toHaveBeenCalledWith(
      'mcp',
      expect.anything(),
      expect.objectContaining({ repoRoot: root + '/physical' }),
      undefined
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
