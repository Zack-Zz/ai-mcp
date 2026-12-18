import { randomUUID } from 'node:crypto';
import { BridgeError } from '../contracts/errors.js';
import type { Artifact } from '../contracts/types.js';
import { captureDelivery, inspectDesktopInputs } from '../workspaces/index.js';
import type { DeskTask } from './desktop-actions.js';

export async function verifyDesktop(
  stateRoot: string,
  task: DeskTask,
  signal: AbortSignal,
  checkContext: () => Promise<void>
) {
  const runId = 'run_' + randomUUID();
  let delivery: DeskTask['delivery'];
  let completeArtifacts: Artifact[] | undefined;
  let passed = false;
  let hold: { pressure: 'warning' | 'critical'; snapshotId: string } | undefined;
  let stopUnconfirmed = false;
  let note = 'Could not validate the current snapshot';
  try {
    const result = await captureDelivery(stateRoot, task, runId, {
      stdout: '',
      stderr: '',
      result: task.workerRef
        ? {
            source: 'background',
            slot: task.slot,
            transport: task.transport,
            simulated: task.simulated === true
          }
        : { source: 'codex-assisted', slot: task.slot },
      ...(task.verificationResume ? { resume: task.verificationResume } : {}),
      signal
    });
    stopUnconfirmed = result.verifications.some((v) => v.stopUnconfirmed);
    completeArtifacts = result.artifacts;
    const actual = await inspectDesktopInputs(stateRoot, task);
    await checkContext();
    const checks = result.verifications;
    const skipped = checks.find(
      (v) => v.exitCode === null && v.stderr.startsWith('MEMORY_PRESSURE_RETRY:')
    );
    if (
      skipped &&
      !result.outOfScope.length &&
      result.snapshotId === actual.snapshotId &&
      checks.every(
        (v) =>
          v.exitCode === 0 || (v.exitCode === null && v.stderr.startsWith('MEMORY_PRESSURE_RETRY:'))
      )
    ) {
      hold = {
        pressure: skipped.stderr.includes('critical') ? 'critical' : 'warning',
        snapshotId: actual.snapshotId
      };
    }
    passed =
      !result.outOfScope.length &&
      result.snapshotId === actual.snapshotId &&
      !actual.outOfScope.length &&
      checks.length === task.spec.verificationIds.length &&
      checks.every((v) => v.exitCode === 0);
    note = passed
      ? 'Review the delivery and its assertions'
      : 'Verification failed or inputs changed';
    delivery = {
      deliveryId: result.deliveryId,
      snapshotId: result.snapshotId,
      changed: actual.changed.slice(0, 200),
      outOfScope: result.outOfScope.slice(0, 200),
      verifications: checks.map((v) => ({
        id: v.id,
        exitCode: v.exitCode,
        durationMs: v.durationMs,
        diagnostic: v.exitCode === 0 ? '' : (v.stderr || v.stdout).slice(-1024)
      })),
      artifacts: result.artifacts.map(({ artifactId, name, sha256, size }) => ({
        artifactId,
        name,
        sha256,
        size
      }))
    };
  } catch (error) {
    stopUnconfirmed ||= error instanceof BridgeError && error.code === 'VERIFICATION_STOP_UNKNOWN';
    note = error instanceof Error ? error.message : 'Desktop verification failed';
  }

  return { delivery, completeArtifacts, passed, hold, stopUnconfirmed, note };
}
