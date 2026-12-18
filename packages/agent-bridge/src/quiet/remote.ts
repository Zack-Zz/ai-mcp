import { BridgeError } from '../contracts/errors.js';
export type RemoteLocator = {
  count(): Promise<number>;
  textContent(): Promise<string | null>;
  inputValue(): Promise<string>;
  fill(value: string): Promise<void>;
  click(): Promise<void>;
  isEnabled(): Promise<boolean>;
};
export type RemotePage = {
  url(): string | Promise<string>;
  locator(selector: string): RemoteLocator;
};
export type RemoteJob = {
  actionId: string;
  marker: string;
  slot: string;
  prompt: string;
  deviceId: string;
  projectId: string;
  sessionId: string;
};
export type RemoteSelectors = {
  device: string;
  project: string;
  session: string;
  input: string;
  send: string;
  submittedPrompt: string;
};
/** An integration must obtain this from its trusted connection owner, never model text or page labels. */
export type RemoteLease = {
  deviceId: string;
  connectionId: string;
  sessionId: string;
  expiresAt: number;
  verify(): Promise<boolean>;
  release(): Promise<void>;
};
export type RemoteOptions = {
  enabled: boolean;
  page: RemotePage;
  selectors: RemoteSelectors;
  acquireExclusive: () => Promise<RemoteLease | undefined>;
  reserve: (actionId: string) => Promise<boolean>;
};
const identifier = /^[A-Za-z0-9_.:-]{1,128}$/;
const officialOrigin = 'https://zcode.z.ai';
const denied = (message: string) => new BridgeError('REMOTE_UNAVAILABLE', message);
/** Opt-in DOM port for an already paired dedicated page. No connection, login or takeover API. */
export async function sendZCodeRemote(
  job: RemoteJob,
  options: RemoteOptions
): Promise<{ status: 'submitted'; actionId: string }> {
  if (!options.enabled) throw denied('Remote delivery is disabled');
  for (const key of ['actionId', 'marker', 'slot', 'deviceId', 'projectId', 'sessionId'] as const)
    if (!identifier.test(job[key]))
      throw new BridgeError('INVALID_ARGUMENT', 'Invalid remote binding');
  if (
    !job.prompt.startsWith('[' + job.slot + ' ' + job.marker + '] ') ||
    Buffer.byteLength(job.prompt) > 65536 ||
    job.prompt.includes('\0')
  )
    throw new BridgeError('INVALID_ARGUMENT', 'Remote task marker does not match');
  const checkOrigin = async () => {
    let url: URL;
    try {
      url = new URL(await options.page.url());
    } catch {
      throw denied('A trusted page is required');
    }
    if (url.origin !== officialOrigin || url.username || url.password)
      throw denied('Only the reviewed official HTTPS origin is allowed');
  };
  await checkOrigin();
  const values = Object.values(options.selectors);
  if (values.some((s) => !s || s.length > 512) || new Set(values).size !== values.length)
    throw denied('Distinct reviewed DOM selectors are required');
  const lease = await options.acquireExclusive();
  if (!lease) throw denied('Dedicated remote connection ownership could not be established');
  let reserved = false,
    clicked = false,
    failed = false;
  try {
    const assertOwnership = async () => {
      await checkOrigin();
      if (
        lease.deviceId !== job.deviceId ||
        lease.sessionId !== job.sessionId ||
        !identifier.test(lease.connectionId) ||
        lease.expiresAt <= Date.now() ||
        !(await lease.verify())
      )
        throw denied('Remote connection ownership is no longer exclusive');
    };
    const at = async (key: keyof RemoteSelectors) => {
      const element = options.page.locator(options.selectors[key]);
      if ((await element.count()) !== 1)
        throw denied('Remote selector must resolve to one element');
      return element;
    };
    const assertBinding = async () => {
      await assertOwnership();
      for (const key of ['device', 'project', 'session'] as const) {
        const expected =
          job[({ device: 'deviceId', project: 'projectId', session: 'sessionId' } as const)[key]];
        if ((await (await at(key)).textContent())?.trim() !== expected)
          throw denied('Remote page identity does not match the assigned task');
      }
    };
    await assertBinding();
    const input = await at('input'),
      send = await at('send');
    if ((await input.inputValue()) !== '')
      throw denied('Remote draft belongs to another operation');
    if (!(await send.isEnabled())) throw denied('Remote send is unavailable');
    // Fence even unsent attempts after fill. Reconciliation owns any abandoned draft.
    if (!(await options.reserve(job.actionId))) throw denied('Remote task was already reserved');
    reserved = true;
    await assertBinding();
    await input.fill(job.prompt);
    await assertBinding();
    if ((await input.inputValue()) !== job.prompt || !(await send.isEnabled()))
      throw denied('Remote draft did not match exactly');
    clicked = true;
    await send.click();
    await assertBinding();
    if (
      (await input.inputValue()) !== '' ||
      (await (await at('submittedPrompt')).textContent()) !== job.prompt
    )
      throw denied('Remote delivery did not produce an exact receipt');
    return { status: 'submitted', actionId: job.actionId };
  } catch (error) {
    failed = true;
    if (clicked)
      throw new BridgeError(
        'DELIVERY_UNKNOWN',
        'Remote delivery was not confirmed. Inspect the bound conversation before any retry.',
        'unknown'
      );
    if (reserved)
      throw new BridgeError(
        'REMOTE_RECONCILE_REQUIRED',
        'Remote draft reservation requires reconciliation before retry.',
        'not_started'
      );
    throw error;
  } finally {
    await lease.release().catch(() => {
      if (!failed)
        throw new BridgeError(
          'DELIVERY_UNKNOWN',
          'Remote lease cleanup requires reconciliation',
          'unknown'
        );
    });
  }
}
