import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ProjectConfig, TaskSpec } from '../contracts/validation.js';
import { BridgeError } from '../contracts/errors.js';
import { digest } from '../runtime/journal.js';
import { inside } from './paths.js';

/** Hash external reference bytes too. Only the fingerprint travels into the group journal. */
export async function contextFingerprint(project: ProjectConfig, spec: TaskSpec): Promise<string> {
  if (!spec.contextRefs.length) return digest([]);
  const files = [];
  try {
    const roots = await Promise.all(
      [project.repoRoot, ...project.contextRoots].map((p) => realpath(p))
    );
    for (const ref of spec.contextRefs) {
      const path = await realpath(resolve(project.repoRoot, ref.path));
      if (!roots.some((root) => inside(root, path)))
        throw new BridgeError('CONTEXT_ESCAPE', 'Context no longer belongs to a registered root');
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      files.push({ path, sha256: hash.digest('hex') });
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('STALE_INPUT', 'A shared context file is unavailable');
  }
  return digest(files);
}
