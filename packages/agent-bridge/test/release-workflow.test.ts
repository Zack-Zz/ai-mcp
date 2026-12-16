import { expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

const workflow = (file: string) =>
  readFileSync(new URL('../../../.github/workflows/' + file + '.yml', import.meta.url), 'utf8');
it('uses the pnpm pin from the root package and a supported Node for CI and releases', () => {
  for (const name of ['ci', 'release']) {
    const source = workflow(name);
    expect(source).not.toMatch(/pnpm\/action-setup@[^\n]+\n +with:\s+version:/);
    expect(source).toContain('node-version: 24');
  }
});
it('keeps a Bridge-only delivery out of the workspace npm release', () => {
  const source = workflow('release');
  expect(source).toContain('paths-ignore:');
  expect(source).toContain('packages/agent-bridge/**');
  expect(source).toContain('README*.md');
  expect(source).toContain('.github/workflows/**');
});
it('requires a matching Bridge version tag on main and tests the exact archive before publishing', () => {
  const source = existsSync(
    new URL('../../../.github/workflows/agent-bridge-release.yml', import.meta.url)
  )
    ? workflow('agent-bridge-release')
    : workflow('release');
  expect(source).toContain('agent-bridge/v*');
  expect(source).toContain('git merge-base --is-ancestor');
  expect(source).toContain('agent-bridge/v$version');
  expect(source).toContain('npm pack --ignore-scripts');
  expect(source).toContain('sha256sum');
  expect(source).toContain('gh release create');
  expect(source).toContain('--verify-tag');
  expect(source).toContain('node_modules/.bin/agent-bridge --help');
  expect(source).not.toMatch(/NPM_TOKEN|pnpm release|npm publish|--clobber/);
});
it('excludes the GitHub-only Bridge from workspace npm publication', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(pkg.private).toBe(true);
  expect(pkg.publishConfig).toBeUndefined();
});
