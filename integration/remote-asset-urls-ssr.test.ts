import { createInstance } from '@module-federation/runtime';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { version } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import ssrEntryLoader from '../src/utils/ssrEntryLoader';
import { createFederationTest } from './helpers/federation';

const major = Number(version.split('.')[0]);
const require = createRequire(import.meta.url);

vi.setConfig({ testTimeout: 60_000 });

type FederationTest = Awaited<ReturnType<typeof createFederationTest>>;
type Urls = Record<'image' | 'publicFile' | 'inlineCss', string>;

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>';
const remoteApp = {
  files: {
    'main.js': `import * as urls from './src/App.js'; window.urls = { ...urls };`,
    'public/public.svg': svg,
    'src/image.svg': svg,
    'src/inline.css': `.box { background-image: url('./image.svg'); }`,
    'src/App.js': `
      export { default as image } from './image.svg';
      export { default as publicFile } from '/public.svg';
      export { default as inlineCss } from './inline.css?inline';`,
  },
  viteConfig: { build: { assetsInlineLimit: 0 } },
  federation: { name: 'remote', exposes: { './App': './src/App.js' } },
};
const hostApp = (remote: { origin: string }) => ({
  files: {
    'main.js': `import('remote/App').then(({ image, publicFile, inlineCss }) => {
      window.urls = { image, publicFile, inlineCss };
    });`,
  },
  remotes: { remote },
  federation: { name: 'host' },
});

async function readUrls({ open }: FederationTest, app: { origin: string }) {
  const { page, waitFor } = await open(app);
  await waitFor('window.urls');
  return (await page.evaluate('window.urls')) as Urls;
}

async function loadOnServer(remote: { origin: string }, strategy: 'vm' | 'temp-file') {
  const host = createInstance({
    name: `host-${strategy}-${remote.origin}`,
    remotes: [{ name: 'remote', type: 'module', entry: `${remote.origin}/remoteEntry.js` }],
    plugins: [
      ssrEntryLoader({
        strategy,
        resolvedShared: {
          '@module-federation/runtime': require.resolve('@module-federation/runtime'),
        },
      }),
    ],
  });
  return { ...(await host.loadRemote<Urls>('remote/App')) };
}

// A server that renders another URL than the browser breaks the hydration.
// In Vite 5, the server build replaces the browser's remote entry in the same directory.
describe.runIf(major >= 6)(`URLs of the assets of a remote on a server (Vite ${version})`, () => {
  it.each(['temp-file', 'vm'] as const)(
    'match the browser for a built remote with the %s strategy',
    async (strategy) => {
      const test = await createFederationTest();
      const remote = await test.app({ ...remoteApp, ssr: 'src/App.js' });
      const host = await test.app(hostApp(remote));

      const urls = await readUrls(test, host);
      expect(urls.image).toMatch(`${remote.origin}/assets/image-`);
      expect(urls.inlineCss).toContain(urls.image);
      expect(await loadOnServer(remote, strategy)).toEqual(urls);
    }
  );

  // Dev SSR of remotes needs Vite 8.
  it.runIf(major >= 8)('match the browser for a remote dev server', async () => {
    const test = await createFederationTest();
    const remote = await test.devApp(remoteApp);
    const host = await test.devApp(hostApp(remote));

    const urls = await readUrls(test, host);
    expect(urls.image).toBe(`${remote.origin}/src/image.svg`);
    expect(await loadOnServer(remote, 'temp-file')).toEqual(urls);
  });

  it('stay paths when the remote renders its own page', async () => {
    const test = await createFederationTest();
    const remote = await test.app({ ...remoteApp, ssr: 'src/App.js' });

    const urls = await readUrls(test, remote);
    expect(urls.image).toMatch(/^\/assets\/image-/);
    const [entry] = (await readdir(remote.outDir)).filter((file) => /^App\.m?js$/.test(file));
    const server = await import(pathToFileURL(path.join(remote.outDir, entry)).href);
    expect({ ...server }).toEqual(urls);
  });
});
