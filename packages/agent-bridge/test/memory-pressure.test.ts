import { describe, expect, it, vi, afterEach } from 'vitest';
import * as pressure from '../src/runtime/memory-pressure.js';
import { runVerification } from '../src/workspaces/verification.js';
afterEach(() => vi.restoreAllMocks());
describe('macOS pressure admission', () => {
  it.each([
    ['1', 'normal'],
    ['2', 'warning'],
    ['4', 'critical'],
    ['0', 'unknown'],
    ['invalid', 'unknown'],
    ['3', 'unknown']
  ])('classifies %s without inventing unknown values', (raw, expected) => {
    expect(pressure.parseMemoryPressure(raw)).toBe(expected);
  });
  it.each(['warning', 'critical'] as const)('defers work at %s pressure', async (level) => {
    vi.spyOn(pressure, 'memoryPressure').mockResolvedValue(level);
    const result = await runVerification(
      {
        id: 'heavy',
        command: process.execPath,
        args: ['-e', "console.log('SHOULD_NOT_RUN')"],
        timeoutMs: 1000
      },
      process.cwd(),
      1024
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('MEMORY_PRESSURE_RETRY');
  });
  it('preserves unknown measurement and allows ordinary admission', async () => {
    vi.spyOn(pressure, 'memoryPressure').mockResolvedValue('unknown');
    const result = await runVerification(
      { id: 'ordinary', command: process.execPath, args: ['-e', ''], timeoutMs: 1000 },
      process.cwd(),
      1024
    );
    expect(result.exitCode).toBe(0);
  });
});
