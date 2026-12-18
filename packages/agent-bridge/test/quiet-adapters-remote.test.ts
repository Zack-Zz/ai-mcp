import { it, expect, vi } from 'vitest';
import {
  sendZCodeRemote,
  type RemoteLocator,
  type RemoteOptions,
  type RemoteJob
} from '../src/quiet/remote.js';
function fixture() {
  const job: RemoteJob = {
    actionId: 'act',
    marker: 'desk-12345678-1234',
    slot: 'Z',
    prompt: '[Z desk-12345678-1234] complete outcome',
    deviceId: 'dev',
    projectId: 'p',
    sessionId: 's'
  };
  let draft = '',
    receipt = '',
    url = 'https://zcode.z.ai/paired-test';
  const texts: Record<string, string> = { d: 'dev', p: 'p', s: 's' };
  const fill = vi.fn(async (value: string) => {
    draft = value;
  });
  const click = vi.fn(async () => {
    receipt = draft;
    draft = '';
  });
  const reserve = vi.fn(async () => true),
    release = vi.fn(async () => {}),
    verify = vi.fn(async () => true);
  const lease = {
    deviceId: 'dev',
    sessionId: 's',
    connectionId: 'exclusive',
    expiresAt: Date.now() + 60000,
    verify,
    release
  };
  const loc = (selector: string): RemoteLocator => ({
    count: async () => 1,
    textContent: async () => (selector === 'r' ? receipt : (texts[selector] ?? null)),
    inputValue: async () => draft,
    fill,
    click,
    isEnabled: async () => true
  });
  const options: RemoteOptions = {
    enabled: true,
    page: { url: () => url, locator: loc },
    selectors: {
      device: 'd',
      project: 'p',
      session: 's',
      input: 'i',
      send: 'b',
      submittedPrompt: 'r'
    },
    acquireExclusive: async () => lease,
    reserve
  };
  return {
    job,
    options,
    fill,
    click,
    reserve,
    release,
    verify,
    texts,
    lease,
    setDraft: (v: string) => {
      draft = v;
    },
    setUrl: (v: string) => {
      url = v;
    }
  };
}
it('is disabled without an explicit enable and never connects or types', async () => {
  const f = fixture();
  await expect(sendZCodeRemote(f.job, { ...f.options, enabled: false })).rejects.toMatchObject({
    code: 'REMOTE_UNAVAILABLE'
  });
  expect(f.fill).not.toHaveBeenCalled();
});
it('sends a complete task only to a uniquely bound exclusive page with exact receipt', async () => {
  const f = fixture();
  expect(await sendZCodeRemote(f.job, f.options)).toEqual({ status: 'submitted', actionId: 'act' });
  expect(f.fill).toHaveBeenCalledWith(f.job.prompt);
  expect(f.click).toHaveBeenCalledOnce();
  expect(f.release).toHaveBeenCalledOnce();
});
it('rejects wrong origin, HTTP, credentials and lookalike hosts', async () => {
  for (const u of [
    'http://zcode.z.ai/',
    'https://zcode.z.ai.attacker.test/',
    'https://evil.test/',
    'https://user:password@zcode.z.ai/'
  ]) {
    const f = fixture();
    f.setUrl(u);
    await expect(sendZCodeRemote(f.job, f.options)).rejects.toMatchObject({
      code: 'REMOTE_UNAVAILABLE'
    });
    expect(f.fill).not.toHaveBeenCalled();
  }
});
it('requires externally verified ownership and preserves an existing draft', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => {
      f.options.acquireExclusive = async () => undefined;
    },
    (f: ReturnType<typeof fixture>) => {
      f.verify.mockResolvedValue(false);
    },
    (f: ReturnType<typeof fixture>) => {
      f.lease.expiresAt = 0;
    },
    (f: ReturnType<typeof fixture>) => {
      f.setDraft('user draft');
    }
  ]) {
    const f = fixture();
    change(f);
    await expect(sendZCodeRemote(f.job, f.options)).rejects.toMatchObject({
      code: 'REMOTE_UNAVAILABLE'
    });
    expect(f.fill).not.toHaveBeenCalled();
    expect(f.click).not.toHaveBeenCalled();
  }
});
it('requires exact device project and session identities', async () => {
  for (const key of ['d', 'p', 's']) {
    const f = fixture();
    f.texts[key] = 'other';
    await expect(sendZCodeRemote(f.job, f.options)).rejects.toMatchObject({
      code: 'REMOTE_UNAVAILABLE'
    });
    expect(f.reserve).not.toHaveBeenCalled();
  }
});
it('does not retry ambiguous clicks and keeps the task fenced', async () => {
  const f = fixture();
  f.click.mockRejectedValue(Error('disconnect'));
  await expect(sendZCodeRemote(f.job, f.options)).rejects.toMatchObject({
    code: 'DELIVERY_UNKNOWN',
    executionDisposition: 'unknown'
  });
  expect(f.click).toHaveBeenCalledOnce();
  expect(f.reserve).toHaveBeenCalledOnce();
  expect(f.release).toHaveBeenCalledOnce();
});
it('stops on identity drift after filling and does not click', async () => {
  const f = fixture();
  f.fill.mockImplementation(async () => {
    f.texts.s = 'other';
  });
  await expect(sendZCodeRemote(f.job, f.options)).rejects.toMatchObject({
    code: 'REMOTE_RECONCILE_REQUIRED'
  });
  expect(f.click).not.toHaveBeenCalled();
});
it('rejects a previously reserved action without editing the page', async () => {
  const f = fixture();
  f.reserve.mockResolvedValue(false);
  await expect(sendZCodeRemote(f.job, f.options)).rejects.toMatchObject({
    code: 'REMOTE_UNAVAILABLE'
  });
  expect(f.fill).not.toHaveBeenCalled();
});
it('preserves uncertain delivery even if lease cleanup also fails', async () => {
  const f = fixture();
  f.click.mockRejectedValue(Error('send disconnected'));
  f.release.mockRejectedValue(Error('cleanup private error'));
  await expect(sendZCodeRemote(f.job, f.options)).rejects.toMatchObject({
    code: 'DELIVERY_UNKNOWN',
    executionDisposition: 'unknown'
  });
});
