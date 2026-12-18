import { realpath } from 'node:fs/promises';
import { BridgeError } from '../contracts/errors.js';
import type { BridgeConfig } from '../contracts/validation.js';
import type { QuietClient } from '../quiet/index.js';

export async function runWorker(
  kind: 'mcp' | 'sidecar',
  config: BridgeConfig,
  callerRef: string,
  groupId: string,
  slot: string,
  client: QuietClient,
  signal?: AbortSignal
) {
  const caller = config.clients.find((c) => c.id === callerRef);
  const profile = config.desktopProfiles?.find((p) => p.workerRef === callerRef);
  const project = config.projects.find((p) => p.id === profile?.projectId);
  if (
    !caller?.sessionId ||
    caller.role !== 'worker' ||
    !profile ||
    !project ||
    !caller.projectIds?.includes(project.id) ||
    (kind === 'sidecar' && profile.transport !== 'antigravity-sidecar') ||
    ![groupId, slot].every((s) => /^[a-zA-Z0-9_.:-]{1,128}$/.test(s))
  )
    throw new BridgeError('POLICY_DENIED', 'Expected an isolated, registered worker binding');
  const { runQuietAdapter } = await import('../quiet/index.js');
  await runQuietAdapter(
    kind,
    client,
    {
      groupId,
      slot,
      engine: profile.engine,
      transport: profile.transport,
      projectId: project.id,
      sessionId: caller.sessionId,
      repoRoot: await realpath(project.repoRoot)
    },
    signal ? { signal } : undefined
  );
}
