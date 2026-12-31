import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizePath, type DevEnvironment, type EnvironmentModuleNode } from 'vite';
import { isHttpUrl } from '../utils/buildPaths';
import { onServerClose, watchFileEvents } from '../utils/devServerHost';
import { findRemoteName } from '../utils/entryScan';
import {
  hasRemotes,
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { isServerContext } from '../utils/remoteConsumerTarget';
import type { DevServer, VitePlugin } from '../utils/viteTypes';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import { getRemoteRequest } from '../virtualModules/virtualRemotes';

const UPDATES_PATH = '/__mf_ssr_updates__';
/**
 * On the watcher, which every plugin of a server shares and which closes with it. Has the ids of the
 * servers that the change of a remote has passed, which ends the updates of apps that are remotes of
 * each other.
 */
const SSR_UPDATE_EVENT = 'mf:ssr-update';
const RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 5000;

const graphIds = new WeakMap<object, string>();

/** A restart of the server replaces the module graph. */
function getGraphId(graph: object): string {
  let id = graphIds.get(graph);
  if (!id) graphIds.set(graph, (id = randomUUID()));
  return id;
}

/**
 * The version of the module that `result`, the answer to a `fetchModule` of `url`, belongs to.
 * `checkModuleVersion` of the SSR entry loader compares it.
 */
export async function getSsrModuleVersion(
  { moduleGraph }: Partial<Pick<DevEnvironment, 'moduleGraph'>>,
  url: string,
  result: unknown
): Promise<string | undefined> {
  if (!moduleGraph || !result || typeof result !== 'object' || 'externalize' in result) return;
  const mod =
    'id' in result && typeof result.id === 'string'
      ? moduleGraph.getModuleById(result.id)
      : await moduleGraph.getModuleByUrl(url);
  if (!mod) return;
  // Vite drops the result of a module that changed while it was transformed.
  const version = mod.transformResult
    ? Math.max(mod.lastInvalidationTimestamp, mod.lastHMRTimestamp)
    : 'outdated';
  return `${getGraphId(moduleGraph)}-${version}`;
}

/**
 * Drops the results of `modules` and of everything that imports them. Vite stops at a module that
 * accepts the change, but servers render without HMR.
 */
function invalidateWithImporters(
  graph: DevEnvironment['moduleGraph'],
  modules: Iterable<EnvironmentModuleNode>
): void {
  const outdated = new Set(modules);
  const seen = new Set<EnvironmentModuleNode>();
  // The loop also visits what it adds.
  for (const mod of outdated) {
    graph.invalidateModule(mod, seen);
    mod.importers.forEach((importer) => outdated.add(importer));
  }
}

/** Tells hosts about a change of `file`, if the graph they render from has it. */
function announceChange(
  server: DevServer,
  graph: DevEnvironment['moduleGraph'],
  file: string,
  modules: EnvironmentModuleNode[] = []
): void {
  const changed = [...modules, ...(graph.getModulesByFile(normalizePath(file)) ?? [])];
  if (!changed.length) return;
  // Vite only does this after the hooks of all plugins, when hosts may have rendered already.
  invalidateWithImporters(graph, changed);
  server.watcher.emit(SSR_UPDATE_EVENT, []);
}

function isRemoteWrapper({ id }: EnvironmentModuleNode, alias: string): boolean {
  const request = id && getRemoteRequest(id);
  return !!request && findRemoteName(request, [alias]) !== undefined;
}

/** Makes `server` load a remote again when it renders, with the modules that use the remote. */
export function refreshSsrRemote(server: DevServer, alias: string, path: string[] = []): void {
  const { environments } = server;
  if (!environments?.ssr) return;
  const serverId = getGraphId(environments.ssr.moduleGraph);
  if (path.includes(serverId)) return;

  let isRefreshed = false;
  for (const { config, hot, moduleGraph } of Object.values(environments)) {
    if (config.consumer !== 'server') continue;
    const wrappers = [...moduleGraph.idToModuleMap.values()].filter(
      (mod) => mod.transformResult && isRemoteWrapper(mod, alias)
    );
    if (!wrappers.length) continue;
    invalidateWithImporters(moduleGraph, wrappers);
    // As after an edit of the host, for frameworks that keep the entry they imported.
    hot.send({ type: 'full-reload', path: '*' });
    isRefreshed = true;
  }
  // The hosts of a remote render its remotes, too.
  if (isRefreshed) server.watcher.emit(SSR_UPDATE_EVENT, [...path, serverId]);
}

/** Tells hosts about every change of the server graph, as a stream of `<change id> <...path>`. */
function serveUpdates(server: DevServer): void {
  const hosts = new Set<ServerResponse>();
  let changeId: string = randomUUID();
  const send = (host: ServerResponse, path: string[] = []) =>
    host.write(`data: ${[changeId, ...path].join(' ')}\n\n`);

  server.watcher.on(SSR_UPDATE_EVENT, (path: string[]) => {
    changeId = randomUUID();
    for (const host of hosts) send(host, path);
  });
  server.middlewares.use(UPDATES_PATH, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    hosts.add(res);
    res.on('close', () => hosts.delete(res));
    // Differs from what the host knows if it missed a change or this server restarted.
    send(res);
  });
  onServerClose(server, () => hosts.forEach((host) => host.end()));
}

/** Refreshes `alias` for the changes of its dev server until `host` closes. */
async function followUpdates(host: DevServer, alias: string, origin: string): Promise<void> {
  const closing = new AbortController();
  onServerClose(host, () => closing.abort());
  const { signal } = closing;
  const url = new URL(UPDATES_PATH, origin);
  const { get } = url.protocol === 'https:' ? https : http;
  let lastId: string | undefined;
  let failures = 0;

  while (!signal.aborted) {
    try {
      const request = get(url, { signal });
      request.on('error', () => {});
      // A script that renders without closing the server still ends.
      request.on('socket', (socket) => socket.unref());
      const [response] = (await once(request, 'response')) as [IncomingMessage];
      if (response.headers['content-type']?.startsWith('text/event-stream')) {
        let received = '';
        for await (const chunk of response.setEncoding('utf8')) {
          const messages = (received + chunk).split('\n\n');
          received = messages.pop()!;
          for (const message of messages) {
            const [id, ...path] = message.slice('data: '.length).split(' ');
            // The host has rendered the state of the first id, unless it had to wait for the remote.
            const isUpdate = lastId ? id !== lastId : failures > 0;
            lastId = id;
            failures = 0;
            if (isUpdate) refreshSsrRemote(host, alias, path);
          }
        }
      } else {
        response.destroy();
        // A deployed remote. With an error, a proxy answers for a server that is not running.
        if (!lastId && response.statusCode! < 500) return;
      }
    } catch {
      // The remote is not running.
    }
    failures++;
    const delayMs = Math.min(failures * RECONNECT_DELAY_MS, MAX_RECONNECT_DELAY_MS);
    await delay(delayMs, undefined, { ref: false, signal }).catch(() => {});
  }
}

/** Lets hosts that render on the server pick up the edits of their remotes. */
export default function pluginSsrRemoteUpdates(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const isRemote = isRemoteContainer(options);
  // By environment, because a restart can call `configureServer` for a server that then fails to start.
  const servers = new WeakMap<object, { server: DevServer; followedRemotes: Set<string> }>();

  return {
    name: 'module-federation-ssr-remote-updates',
    apply: 'serve',
    configureServer(server) {
      const { environments } = server;
      if (!environments?.ssr) return;
      const state = { server, followedRemotes: new Set<string>() };
      for (const environment of Object.values(environments)) servers.set(environment, state);
      if (!isRemote) return;

      serveUpdates(server);
      // Vite calls no `hotUpdate` hooks then.
      if (server.config.server.hmr === false) {
        watchFileEvents(server.watcher, (file) =>
          announceChange(server, environments.ssr.moduleGraph, file)
        );
      }
    },
    hotUpdate: {
      // After the plugins that add the modules a file belongs to.
      order: 'post',
      handler({ file, modules, server }) {
        if (!isRemote || this.environment?.name !== 'ssr') return;
        announceChange(server, this.environment.moduleGraph, file, modules);
      },
    },
    transform: {
      filter: { id: FEDERATION_ID_RE },
      handler(_code, id) {
        const state = this.environment && servers.get(this.environment);
        if (!state || !hasRemotes(options) || !isServerContext(this, false)) return;
        const request = getRemoteRequest(id);
        const alias = request && findRemoteName(request, Object.keys(options.remotes));
        if (!alias || state.followedRemotes.has(alias)) return;
        const { entry } = options.remotes[alias];
        if (!isHttpUrl(entry)) return;
        state.followedRemotes.add(alias);
        void followUpdates(state.server, alias, entry);
      },
    },
  };
}
