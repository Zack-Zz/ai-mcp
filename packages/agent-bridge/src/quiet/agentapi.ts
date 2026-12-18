import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
import { BridgeError } from '../contracts/errors.js';
const executeFile = promisify(execFile);
export type AgentApiExecute = (
  command: string,
  args: string[],
  options: { shell: false; timeout: number; maxBuffer: number; encoding: 'utf8' }
) => Promise<unknown>;
export type AgentApiInput = {
  command?: string;
  conversationId: string;
  prompt: string;
  timeoutMs?: number;
  execute?: AgentApiExecute;
};
/** agentapi is supplied by the native App Sidecar environment. Never invoke a shell. */
export async function sendAgentApi(input: AgentApiInput): Promise<{ status: 'submitted' }> {
  const { conversationId, prompt, command = 'agentapi', timeoutMs = 10000 } = input;
  if (
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(conversationId) ||
    !prompt ||
    Buffer.byteLength(prompt) > 65536 ||
    prompt.includes('\0') ||
    (command !== 'agentapi' && !isAbsolute(command)) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 60000
  )
    throw new BridgeError('INVALID_ARGUMENT', 'Invalid native message binding');
  try {
    await (input.execute ?? executeFile)(command, ['send-message', conversationId, prompt], {
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 65536,
      encoding: 'utf8'
    });
    return { status: 'submitted' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES')
      throw new BridgeError('ADAPTER_UNAVAILABLE', 'Native Sidecar agentapi is unavailable');
    throw new BridgeError(
      'DELIVERY_UNKNOWN',
      'Native delivery was not confirmed; reconcile the bound conversation before continuing',
      'unknown'
    );
  }
}
