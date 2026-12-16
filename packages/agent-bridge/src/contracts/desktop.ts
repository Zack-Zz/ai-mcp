import { z } from 'zod';
import { BridgeError } from './errors.js';
import { taskSpecSchema } from './validation.js';

export const desktopVerbs = [
  'preflight',
  'create',
  'get',
  'watch',
  'claim',
  'report',
  'feedback',
  'cancel',
  'verify',
  'review'
] as const;
const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const text = z.string().trim().min(1).max(4096);
const base = { groupId: id, coordinatorSessionId: id };
const write = { ...base, requestId: id, slot: id };
const plan = {
  ...base,
  tasks: z
    .array(
      z.strictObject({
        slot: id,
        engine: z.enum(['zcode', 'antigravity']),
        projectId: id,
        dependsOn: z.array(id).max(16).default([]),
        taskSpec: taskSpecSchema
      })
    )
    .min(1)
    .max(16)
};
export const desktopCommand = z.discriminatedUnion('verb', [
  z.strictObject({ ...plan, verb: z.literal('preflight') }),
  z.strictObject({ ...plan, verb: z.literal('create'), requestId: id }),
  z.strictObject({ ...base, verb: z.literal('get') }),
  z.strictObject({
    ...base,
    verb: z.literal('watch'),
    cursor: z.int().nonnegative().default(0),
    waitMs: z.int().min(0).max(45000).default(0)
  }),
  z.strictObject({
    ...write,
    verb: z.literal('claim'),
    focus: z.enum(['clear', 'busy']),
    resume: z.boolean().default(false)
  }),
  z.strictObject({
    ...write,
    verb: z.literal('report'),
    actionId: id,
    marker: id,
    sessionId: id,
    status: z.enum([
      'sent',
      'queued',
      'running',
      'blocked',
      'unknown',
      'yielded',
      'confirmed',
      'stopped'
    ]),
    repoRoot: text.optional(),
    head: id.optional(),
    stopped: z.boolean().default(false),
    queueEmpty: z.boolean().default(false),
    toolsIdle: z.boolean().default(false),
    cancelled: z.boolean().default(false),
    notSent: z.boolean().default(false),
    appliedIssueId: id.optional(),
    note: text.optional()
  }),
  z.strictObject({ ...write, verb: z.literal('feedback'), issueId: id, message: text }),
  z.strictObject({ ...write, verb: z.literal('cancel') }),
  z.strictObject({ ...write, verb: z.literal('verify') }),
  z.strictObject({
    ...write,
    verb: z.literal('review'),
    deliveryId: id,
    verdict: z.enum(['accept', 'rework']),
    note: text
  })
]);
export type DesktopCommand = z.output<typeof desktopCommand>;
export type DesktopPlan = Extract<DesktopCommand, { verb: 'create' | 'preflight' }>;
export type DesktopWrite = Extract<DesktopCommand, { requestId: string }>;
export function parseDesktop(operation: string, input: unknown): DesktopCommand {
  if (!input || typeof input !== 'object' || Array.isArray(input) || 'verb' in input)
    throw new BridgeError('INVALID_ARGUMENT', 'Expected desktop operation object');
  const result = desktopCommand.safeParse({ ...input, verb: operation.slice('desktop.'.length) });
  if (!result.success)
    throw new BridgeError(
      'INVALID_ARGUMENT',
      'Invalid desktop request: ' + result.error.issues.map((i) => i.path.join('.')).join(', ')
    );
  return result.data;
}
