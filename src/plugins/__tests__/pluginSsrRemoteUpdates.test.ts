import { EventEmitter, once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getDefaultMockOptions } from '../../utils/__tests__/helpers';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import type { NormalizedModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import { getRemoteVirtualModule } from '../../virtualModules/virtualRemotes';
import pluginSsrRemoteUpdates from '../pluginSsrRemoteUpdates';

const SSR_UPDATE_EVENT = 'mf:ssr-update';

/** The parts of a dev server that the plugin uses. */
function createDevServer(options: NormalizedModuleFederationOptions) {
  const plugin = pluginSsrRemoteUpdates(options);
  const modules = new Map<
    string,
    { id: string; transformResult: object | null; importers: Set<unknown> }
  >();
  const environment = {
    config: { consumer: 'server' },
    hot: { send: vi.fn() },
    moduleGraph: {
      idToModuleMap: modules,
      invalidateModule: (mod: { transformResult: object | null }) => (mod.transformResult = null),
    },
  };
  let handler: RequestListener | undefined;
  const watcher = Object.assign(new EventEmitter(), { close: async () => {} });
  const server = {
    config: { server: {} },
    environments: { ssr: environment },
    middlewares: { use: (_path: string, listener: RequestListener) => (handler = listener) },
    watcher,
  };
  callHook(plugin.configureServer, {} as never, server as never);
  onTestFinished(() => watcher.close());
  return { environment, modules, plugin, watcher, handler };
}

const createRemote = () =>
  createDevServer(getDefaultMockOptions({ exposes: { './App': { import: './App' } } }));

async function listen(listener: RequestListener) {
  const http = createServer(listener).listen(0, '127.0.0.1');
  await once(http, 'listening');
  onTestFinished(() => {
    http.closeAllConnections();
    http.close();
  });
  return (http.address() as AddressInfo).port;
}

/** Renders a module of the remote, and returns how often the host has dropped it since. */
function startHost(port: number) {
  const entry = `http://127.0.0.1:${port}/remoteEntry.js`;
  const options = getDefaultMockOptions({
    remotes: {
      remote: {
        name: 'remote',
        type: 'module',
        entry,
        entryGlobalName: 'remote',
        shareScope: 'default',
      },
    },
  });
  const { environment, modules, plugin, watcher } = createDevServer(options);
  const id = getRemoteVirtualModule('remote/App', 'serve', true, 'server', options).getResolvedId();
  const render = () => {
    modules.set(id, { id, transformResult: {}, importers: new Set() });
    callHook(plugin.transform, { environment } as never, '', id, {} as never);
  };
  render();
  return { render, watcher, getRefreshes: () => environment.hot.send.mock.calls.length };
}

const flush = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

it('passes a change on, but not in circles', async () => {
  const remote = createRemote();
  const host = startHost(await listen(remote.handler!));
  const paths: string[][] = [];
  host.watcher.on(SSR_UPDATE_EVENT, (path: string[]) => paths.push(path));
  await flush();
  remote.watcher.emit(SSR_UPDATE_EVENT, ['other']);
  await vi.waitFor(() => expect(paths).toEqual([['other', expect.any(String)]]));

  // The remote also has the host as a remote.
  host.render();
  remote.watcher.emit(SSR_UPDATE_EVENT, [...paths[0], 'remote']);
  await flush();
  expect(host.getRefreshes()).toBe(1);
});

it('asks a deployed remote only once', async () => {
  const requests: string[] = [];
  const port = await listen((req, res) => {
    requests.push(req.url!);
    res.setHeader('Content-Type', 'text/html').end('<html></html>');
  });
  startHost(port).render();
  await flush(1500);
  expect(requests).toEqual(['/__mf_ssr_updates__']);
});

it('does not keep the process of the host running', async () => {
  const countSockets = () =>
    process.getActiveResourcesInfo().filter((type) => type === 'TCPSocketWrap').length;
  const port = await listen(createRemote().handler!);
  // Those of the other tests close.
  await vi.waitFor(() => expect(countSockets()).toBe(0));
  startHost(port);
  // The one of the remote, which runs in this process, too.
  await vi.waitFor(() => expect(countSockets()).toBe(1));
  await flush();
  expect(countSockets()).toBe(1);
});
