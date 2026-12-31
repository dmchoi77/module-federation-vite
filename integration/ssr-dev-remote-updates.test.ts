import {
  version as viteVersion,
  type Plugin,
  type RunnableDevEnvironment,
  type ViteDevServer,
} from 'vite';
import { describe, expect, it } from 'vitest';
import { createFederationTest, type AppOptions } from './helpers/federation';

const exposes = { './App': './src/App.js' };
const remoteFiles = (value: string) => ({
  'index.html': '',
  'src/App.js': `import { value } from './value.js';\nexport default () => value;\n`,
  'src/value.js': `export const value = '${value}';\n`,
});
const hostFiles = (name: string) => ({
  'index.html': '',
  'entry.js': `import App from '${name}/App';\nexport const render = () => App();\n`,
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Host {
  server: ViteDevServer;
}
const renderWithSsrLoadModule = async ({ server }: Host) =>
  (await server.ssrLoadModule('/entry.js')).render();
const renderWithRunner = async ({ server }: Host) =>
  (await (server.environments.ssr as RunnableDevEnvironment).runner.import('/entry.js')).render();

/** Waits until the server renders `expected`, as after an edit the user makes by hand. */
const expectRender = (host: Host, expected: string, render = renderWithSsrLoadModule) =>
  expect.poll(() => render(host), { timeout: 10_000 }).toBe(expected);

// The plugin supports SSR in dev from Vite 8.
describe.runIf(Number.parseInt(viteVersion, 10) >= 8)('SSR in dev after a remote changes', () => {
  async function start(name: string, viteConfig?: AppOptions['viteConfig']) {
    const { devApp } = await createFederationTest();
    const remote = await devApp({
      files: remoteFiles('one'),
      federation: { name, exposes },
      viteConfig,
    });
    const startHost = (hostName: string) =>
      devApp({
        files: hostFiles(name),
        federation: { name: hostName },
        remotes: { [name]: remote },
      });
    return { devApp, remote, startHost, host: await startHost(`${name}Host`) };
  }

  it.each([
    ['ssrLoadModule', renderWithSsrLoadModule, true],
    ['the runner of the environment, without HMR in the remote', renderWithRunner, false],
  ] as const)(
    'renders the edited module with %s',
    async (_name, render, hmr) => {
      const { remote, host } = await start(render.name, hmr ? {} : { server: { hmr } });
      expect(await render(host)).toBe('one');
      for (const value of ['two', 'three']) {
        await remote.writeFiles(remoteFiles(value));
        await expectRender(host, value, render);
      }
    },
    60_000
  );

  it('updates every host in the process and the remote itself', async () => {
    const { remote, host, startHost } = await start('several');
    const otherHost = await startHost('severalOtherHost');
    const renderRemote = async () => (await remote.server.ssrLoadModule('/src/App.js')).default();
    await expectRender(host, 'one');
    await expectRender(otherHost, 'one');
    for (const value of ['two', 'three']) {
      await remote.writeFiles(remoteFiles(value));
      // Vite tells the hosts that their code is current once the remote has the new one.
      await expect.poll(renderRemote, { timeout: 10_000 }).toBe(value);
      await expectRender(host, value);
      await expectRender(otherHost, value);
    }
  }, 60_000);

  it('updates the remotes of a remote', async () => {
    const { devApp, remote } = await start('inner');
    const outer = await devApp({
      files: {
        'index.html': '',
        'src/App.js': `import App from 'inner/App';\nexport default () => 'outer ' + App();\n`,
      },
      federation: { name: 'outer', exposes },
      remotes: { inner: remote },
    });
    const host = await devApp({
      files: hostFiles('outer'),
      federation: { name: 'outerHost' },
      remotes: { outer },
    });
    await expectRender(host, 'outer one');
    await remote.writeFiles(remoteFiles('two'));
    await expectRender(host, 'outer two');
  }, 60_000);

  it('renders an edit that the importer accepts', async () => {
    const { remote, host } = await start('accepting');
    await remote.writeFiles({
      'src/App.js': `${remoteFiles('')['src/App.js']}import.meta.hot?.accept('./value.js', () => {});\n`,
      'src/value.js': `export const value = 'accepted one';\n`,
    });
    await expectRender(host, 'accepted one');
    await remote.writeFiles({ 'src/value.js': `export const value = 'accepted two';\n` });
    await expectRender(host, 'accepted two');
  }, 60_000);

  it('renders a virtual module that changes with a file', async () => {
    const id = '\0virtual:data';
    let data = 'one';
    const virtual: Plugin = {
      name: 'test-virtual',
      resolveId: (source) => (source === 'virtual:data' ? id : undefined),
      load: (loaded) => (loaded === id ? `export const value = '${data}';` : undefined),
      async hotUpdate({ file }) {
        // Vite drops the module after this, while the host already renders.
        if (this.environment.name === 'later') await wait(1500);
        const mod = file.endsWith('data.txt') && this.environment.moduleGraph.getModuleById(id);
        if (mod) return [mod];
      },
    };
    const { remote, host } = await start('virtual', {
      plugins: [virtual],
      environments: { later: { consumer: 'server' } },
    });
    await remote.writeFiles({
      'data.txt': data,
      'src/App.js': `import { value } from 'virtual:data';\nexport default () => 'data ' + value;\n`,
    });
    await expectRender(host, 'data one');
    data = 'two';
    await remote.writeFiles({ 'data.txt': data });
    await expectRender(host, 'data two');
  }, 60_000);

  it('renders an edit made while the host loads the remote', async () => {
    let onLoad = () => {};
    const isLoading = new Promise<void>((resolve) => (onLoad = resolve));
    const slow: Plugin = {
      name: 'test-slow',
      async transform(_code, id) {
        if (!id.includes('/slow.js')) return;
        onLoad();
        await wait(1500);
      },
    };
    const { devApp } = await createFederationTest();
    const remote = await devApp({
      files: {
        ...remoteFiles('one'),
        'src/App.js': `import { value } from './value.js';\nimport './slow.js';\nexport default () => value;\n`,
        'src/slow.js': '',
      },
      federation: { name: 'loading', exposes },
      viteConfig: { plugins: [slow] },
    });
    const host = await devApp({
      files: hostFiles('loading'),
      federation: { name: 'loadingHost' },
      remotes: { loading: remote },
    });
    const first = renderWithSsrLoadModule(host);
    await isLoading;
    await wait(300);
    await remote.writeFiles({ 'src/value.js': remoteFiles('two')['src/value.js'] });
    await wait(300);
    // Must not wait for the load that has the old module.
    const second = renderWithSsrLoadModule(host);
    await Promise.all([first, second]);
    await expectRender(host, 'two');
  }, 60_000);

  it('loads the exposes of a remote that restarted', async () => {
    const { devApp, remote, host } = await start('restarted');
    await expectRender(host, 'one');
    await remote.server.close();
    await devApp({
      files: { 'index.html': '', 'src/New.js': `export default () => 'new';\n` },
      federation: { name: 'restarted', exposes: { './App': './src/New.js' } },
      viteConfig: { server: { port: Number(new URL(remote.origin).port), strictPort: true } },
    });
    await expectRender(host, 'new');
  }, 60_000);
});
