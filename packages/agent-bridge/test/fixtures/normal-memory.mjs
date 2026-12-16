// Only the source-based integration fixture and its spawned Bridge runtime load
// this module. Background load on the machine must not change the fixture case.
import { URL } from 'node:url';
import { registerHooks } from 'node:module';

const verifier = new URL('../../src/workspaces/verification.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === verifier && specifier === '../runtime/memory-pressure.js') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export async function memoryPressure(){return "normal"}'
      };
    }
    return nextResolve(specifier, context);
  }
});
