import pkg from '../../package.json' with { type: 'json' };
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, type ServeStdioOptions } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { BridgeError } from '../contracts/errors.js';
import { errorReply } from '../client/protocol.js';
import { sendAgentApi, type AgentApiExecute } from './agentapi.js';
export type QuietClient = {
  dispatch(operation: string, body: unknown, signal?: AbortSignal): Promise<unknown>;
};
export type QuietBinding = {
  groupId: string;
  slot: string;
  engine: 'zcode' | 'antigravity';
  transport?: 'zcode-mcp' | 'zcode-remote' | 'antigravity-sidecar' | undefined;
  sessionId: string;
  projectId: string;
  repoRoot: string;
};
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const jobSchema = z.object({
  groupId: id,
  job: z
    .object({
      actionId: id,
      marker: id,
      prompt: z.string().min(1).max(65536),
      sessionId: z.string(),
      slot: id,
      projectId: id,
      engine: z.enum(['zcode', 'antigravity']),
      repoRoot: z.string()
    })
    .nullable(),
  complete: z.boolean().optional()
});
type Job = NonNullable<z.infer<typeof jobSchema>['job']>;
function checkJob(value: unknown, binding: QuietBinding) {
  const parsed = jobSchema.safeParse(value);
  if (!parsed.success) throw new BridgeError('PROTOCOL_ERROR', 'Invalid worker delivery');
  const { groupId, job } = parsed.data;
  if (
    groupId !== binding.groupId ||
    (job &&
      (['slot', 'engine', 'sessionId', 'projectId', 'repoRoot'] as const).some(
        (key) => job[key] !== binding[key]
      ))
  )
    throw new BridgeError(
      'INVALID_TASK_BINDING',
      'Worker delivery does not match the native session'
    );
  return parsed.data;
}
function report(
  client: QuietClient,
  b: QuietBinding,
  job: Pick<Job, 'actionId' | 'marker'>,
  status: string,
  requestId: string = randomUUID(),
  evidence: Record<string, unknown> = {}
) {
  return client.dispatch('worker.report', {
    groupId: b.groupId,
    slot: b.slot,
    sessionId: b.sessionId,
    actionId: job.actionId,
    marker: job.marker,
    status,
    requestId,
    ...evidence
  });
}
export async function runSidecar(
  client: QuietClient,
  binding: QuietBinding,
  options: { signal?: AbortSignal; execute?: AgentApiExecute; command?: string } = {}
) {
  if (binding.engine !== 'antigravity')
    throw new BridgeError('INVALID_TASK_BINDING', 'Sidecar requires an Antigravity session');
  while (!options.signal?.aborted) {
    const result = checkJob(
      await client
        .dispatch(
          'worker.take',
          {
            groupId: binding.groupId,
            slot: binding.slot,
            repoRoot: binding.repoRoot,
            waitMs: 45000
          },
          options.signal
        )
        .catch((error: unknown) => {
          if (
            error instanceof BridgeError &&
            error.code === 'CONNECTION_TIMEOUT' &&
            error.executionDisposition === 'not_started'
          )
            return { groupId: binding.groupId, job: null };
          throw error;
        }),
      binding
    );
    if (result.complete) return;
    if (!result.job) continue;
    const job = result.job;
    if (options.signal?.aborted) {
      await report(client, binding, job, 'unknown');
      throw new BridgeError(
        'REQUEST_ABORTED',
        'Claim persisted before worker shutdown; reconcile the original task',
        'unknown'
      );
    }
    try {
      await sendAgentApi({
        conversationId: binding.sessionId,
        prompt: job.prompt,
        ...(options.command ? { command: options.command } : {}),
        ...(options.execute ? { execute: options.execute } : {})
      });
    } catch (error) {
      await report(client, binding, job, 'unknown');
      throw error;
    }
    // A successful call is delivery only. The worker's MCP finish and native Stop
    // must both reach the coordinator before any independent verification.
    // Only the agent can report its actual execution start.
  }
}
// Keep long waits inside one MCP request. Only empty, acknowledged waits can be renewed.
async function waitForAssignment(
  client: QuietClient,
  binding: QuietBinding,
  waitMs: number,
  signal?: AbortSignal
) {
  const { groupId, slot } = binding;
  const deadline = Date.now() + waitMs;
  let remaining = waitMs;
  for (;;) {
    signal?.throwIfAborted();
    const slice = Math.min(remaining, 45000);
    const result = checkJob(
      await client.dispatch(
        'worker.take',
        { groupId, slot, repoRoot: binding.repoRoot, waitMs: slice },
        signal
      ),
      binding
    );
    remaining = Math.max(0, deadline - Date.now());
    if (result.job || result.complete || remaining <= 0) return result;
  }
}
export function createQuietMcpServer(client: QuietClient, binding: QuietBinding) {
  const server = new McpServer(
    { name: 'agent-bridge-worker', version: pkg.version },
    { capabilities: { tools: {} } }
  );
  const execute = async (
    operation: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ) => {
    let reply;
    try {
      const data =
        operation === 'worker.take'
          ? await waitForAssignment(client, binding, Number(args.waitMs), signal)
          : await report(
              client,
              binding,
              args as { actionId: string; marker: string },
              String(args.status),
              String(args.requestId),
              args.status === 'finished'
                ? { queueEmpty: args.queueEmpty, toolsIdle: args.toolsIdle }
                : {}
            );
      reply = { apiVersion: 'agent-bridge/v1', operation, data };
    } catch (error) {
      reply = errorReply(operation, error);
    }
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(reply) }],
      isError: 'error' in reply
    };
  };
  if (binding.engine === 'zcode' && (!binding.transport || binding.transport === 'zcode-mcp'))
    server.registerTool(
      'bridge_worker_wait',
      {
        description:
          'Wait locally for one complete authorized task in this exact session. Organize implementation and testing independently. Returns on work, group closure or the requested deadline. Keep waitMs below the client tool timeout.',
        inputSchema: z.strictObject({ waitMs: z.int().min(0).max(300000).default(45000) }),
        annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false }
      },
      (args, ctx) => execute('worker.take', args, ctx.mcpReq.signal)
    );
  server.registerTool(
    'bridge_worker_status',
    {
      description:
        'Check the exact current action for cancellation at work boundaries. If cancelling is true, stop further work, drain tools and queued inputs, then finish the bound action as cancelled. Cancellation never accepts delivery.',
      inputSchema: z.strictObject({ actionId: id, marker: id }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
    },
    async (args) => {
      try {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                apiVersion: 'agent-bridge/v1',
                operation: 'worker.status',
                data: await client.dispatch('worker.status', {
                  groupId: binding.groupId,
                  slot: binding.slot,
                  sessionId: binding.sessionId,
                  ...args
                })
              })
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(errorReply('worker.status', error)) }
          ],
          isError: true
        };
      }
    }
  );
  server.registerTool(
    'bridge_worker_report',
    {
      description:
        'Report running, blocked or uncertain delivery for the exact claimed action. Preserve requestId on retry.',
      inputSchema: z.strictObject({
        actionId: id,
        marker: id,
        requestId: id,
        status: z.enum(['running', 'blocked', 'unknown'])
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false }
    },
    (args) => execute('worker.report', args)
  );
  server.registerTool(
    'bridge_worker_finish',
    {
      description:
        'Report the whole assigned outcome and self-checks complete. When status reports cancellation, first stop work and drain all tools and queued input, then report finish and emit a bound final cancelled answer. Cancellation never counts as acceptance. This never grants acceptance. Only call after all other tools have ended and the pending input queue is empty. After the response, emit the final assistant answer starting with [slot marker] using the exact assigned values, then stop so the native Hook can confirm it.',
      inputSchema: z.strictObject({
        actionId: id,
        marker: id,
        requestId: id,
        queueEmpty: z.literal(true),
        toolsIdle: z.literal(true)
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false }
    },
    (args) => execute('worker.report', { ...args, status: 'finished' })
  );
  return server;
}
export async function runQuietAdapter(
  kind: 'mcp' | 'sidecar',
  client: QuietClient,
  binding: QuietBinding,
  options: Pick<ServeStdioOptions, 'transport'> & { signal?: AbortSignal } = {}
) {
  if (kind === 'sidecar') return runSidecar(client, binding, options);
  const handle = serveStdio(() => createQuietMcpServer(client, binding), {
    ...options,
    legacy: 'serve'
  });
  if (options.signal) {
    const stop = () => {
      void handle.close();
    };
    options.signal.addEventListener('abort', stop, { once: true });
    if (options.signal.aborted) stop();
  }
  return handle;
}
