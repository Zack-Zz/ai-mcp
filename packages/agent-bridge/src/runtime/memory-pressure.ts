import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type MemoryPressure = 'normal' | 'warning' | 'critical' | 'unknown';
const execute = promisify(execFile);

/** macOS dispatch memory pressure levels are bit flags, not percentages. */
export function parseMemoryPressure(output: string): MemoryPressure {
  switch (output.trim()) {
    case '1':
      return 'normal';
    case '2':
      return 'warning';
    case '4':
      return 'critical';
    default:
      return 'unknown';
  }
}

/** A denied, unavailable or unrecognized measurement stays unknown. */
export async function memoryPressure(): Promise<MemoryPressure> {
  if (process.platform !== 'darwin') return 'unknown';
  try {
    const { stdout } = await execute(
      '/usr/sbin/sysctl',
      ['-n', 'kern.memorystatus_vm_pressure_level'],
      { timeout: 1500, maxBuffer: 128, encoding: 'utf8' }
    );
    return parseMemoryPressure(stdout);
  } catch {
    return 'unknown';
  }
}
