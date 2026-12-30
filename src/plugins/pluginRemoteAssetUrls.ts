import * as path from 'node:path';
import { isCSSRequest, type Plugin } from 'vite';
import { FETCHED_URL } from '../utils/fetchedUrl';
import {
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { stripQueryAndHash } from '../utils/pathNormalization';
import { isServerContext } from '../utils/remoteConsumerTarget';
import type { ViteConfig, VitePlugin } from '../utils/viteTypes';

const RESOLVER = '__mfAssetUrl';

// What Vite puts into the modules it generates: a path in dev, a placeholder in a build.
const DEV_URL = String.raw`\/(?!\/)`;
const BUILD_URL = '__VITE_(?:PUBLIC_)?(?:ASSET|CSS_URL)__';

// Workers have their own URLs, and `?raw` returns the source of the file.
const IGNORED_QUERY_RE = /[?&](?:worker|sharedworker|worker_file|raw)\b/;
const URL_QUERY_RE = /[?&]url\b/;
const WASM_RE = /\.wasm(?:\?|$)/;

function createPatterns(url: string) {
  const expression = String.raw`"${url}[^"\n]*"|import\.meta\.ROLLDOWN_FILE_URL_[\w$]+`;
  return {
    assetModule: new RegExp(String.raw`(\bexport default )(${expression})(?=;?\s*$)`),
    wasmModule: new RegExp(
      String.raw`(\b(?:initWasm|compileWasm)\((?:opts, )?|\b__vite__wasmUrl = )(${expression})`,
      'g'
    ),
    cssUrl: new RegExp(String.raw`(\burl\(\s*(["']?))(${url}[^"')]*)(?=\2\s*\))`, 'g'),
  };
}

// The CSS as a string: of a stylesheet in dev, and of a `?inline` import.
const CSS_MODULE_RE =
  /^((?:const __vite__css =|export default) )("[^"\\\n]*(?:\\.[^"\\\n]*)*")(?=;?$)/m;

function resolveCssUrls(css: string, cssUrl: RegExp) {
  const parts: string[] = [];
  let end = 0;
  for (const match of css.matchAll(cssUrl)) {
    const [, start, , url] = match;
    const urlStart = match.index + start.length;
    parts.push(JSON.stringify(css.slice(end, urlStart)), `${RESOLVER}(${JSON.stringify(url)})`);
    end = urlStart + url.length;
  }
  if (parts.length) return [...parts, JSON.stringify(css.slice(end))].join(' + ');
}

/**
 * The function that the URLs are passed to. It is a function declaration, so that it can follow the
 * code that calls it.
 *
 * On the page of the remote itself, the path is right and stays as it is: the server of an SSR app
 * renders the same one. A server resolves the URL only for a module that it fetched from the remote.
 */
function getResolverCode(isServer: boolean, resolve: string, guard = '') {
  const body = isServer
    ? `
  var moduleUrl = import.meta.${FETCHED_URL} || import.meta.url;
  return /^https?:/.test(moduleUrl) ? new URL(url, moduleUrl).href : url;`
    : `${guard}
  var resolved = new URL(${resolve}, import.meta.url).href;
  var isOwnPage = typeof document !== 'undefined' && new URL(url, document.baseURI).href === resolved;
  return isOwnPage ? url : resolved;`;
  return `\nfunction ${RESOLVER}(url) {${body}\n}\n`;
}

/** Vue templates write the path of an asset into the code in dev, instead of importing it. */
function importVueTemplateAssets(plugins: readonly Plugin[]) {
  const options = plugins.find(({ name }) => name === 'vite:vue')?.api?.options;
  if (!options) return;
  const { transformAssetUrls } = options.template ?? {};
  const isObject = typeof transformAssetUrls === 'object' && transformAssetUrls !== null;
  if (transformAssetUrls === false || (isObject && 'base' in transformAssetUrls)) return;
  const hasTags = isObject && Object.values(transformAssetUrls).some(Array.isArray);
  options.template = {
    ...options.template,
    transformAssetUrls: {
      ...(hasTags ? { tags: transformAssetUrls } : transformAssetUrls),
      base: '',
    },
  };
}

/**
 * Makes the URLs of the assets that a remote imports into JS point to the remote.
 *
 * Vite writes them as paths, such as `/assets/logo.svg`, which the browser resolves against the page
 * and so against the host. They are resolved against the module instead, at runtime, because a remote
 * does not know where it is deployed.
 *
 * Does nothing when the user already decided on the URLs: with a relative or absolute `base` or
 * `experimental.renderBuiltUrl` in a build, and with `server.origin` in dev.
 */
export default function pluginRemoteAssetUrls(
  options: NormalizedModuleFederationOptions
): VitePlugin[] {
  if (!isRemoteContainer(options)) return [];

  let config: ViteConfig;
  let isActive = false;
  let patterns: ReturnType<typeof createPatterns>;

  return [
    {
      name: 'module-federation-remote-asset-urls',
      enforce: 'post',
      configResolved(resolvedConfig) {
        config = resolvedConfig;
        const isBuild = config.command === 'build';
        patterns = createPatterns(isBuild ? BUILD_URL : DEV_URL);
        isActive = isBuild
          ? /^\/(?!\/)/.test(config.base) && !config.experimental?.renderBuiltUrl
          : !config.server.origin;
        if (isActive && !isBuild) importVueTemplateAssets(config.plugins);
      },
      transform(code, id, transformOptions) {
        if (!isActive || IGNORED_QUERY_RE.test(id)) return;
        const isBuild = config.command === 'build';
        const isServer = isServerContext(
          this,
          transformOptions?.ssr === true || Boolean(config.build.ssr)
        );
        const wrap = (_match: string, start: string, url: string) =>
          `${start}/* @__PURE__ */ ${RESOLVER}(${url})`;

        let result = code;
        if (WASM_RE.test(id) && !URL_QUERY_RE.test(id)) {
          // Servers read the file themselves.
          if (!isServer) result = code.replace(patterns.wasmModule, wrap);
        } else if (URL_QUERY_RE.test(id) || config.assetsInclude(stripQueryAndHash(id))) {
          result = code.replace(patterns.assetModule, wrap);
        } else if (isCSSRequest(id)) {
          result = code.replace(CSS_MODULE_RE, (match, start: string, literal: string) => {
            const css = resolveCssUrls(JSON.parse(literal), patterns.cssUrl);
            return css ? start + css : match;
          });
        }
        if (result === code) return;
        // In a build, `renderChunk` adds the function: it depends on the directory of the chunk.
        return { code: isBuild ? result : result + getResolverCode(isServer, 'url'), map: null };
      },
      renderChunk(code, chunk, { format }) {
        if (!code.includes(`${RESOLVER}(`) || code.includes(`function ${RESOLVER}(`)) return null;
        // Only ES modules have an URL, and only they can be loaded from another origin.
        if (format !== 'es') return { code: code.replaceAll(`${RESOLVER}(`, '('), map: null };
        const isServer = isServerContext(this, Boolean(config.build.ssr));
        const base = JSON.stringify(config.base);
        const root = path.posix.relative(path.posix.dirname(chunk.fileName), '.');
        const resolve = `${JSON.stringify(root ? `${root}/` : './')} + url.slice(${config.base.length})`;
        // A plugin can still render another URL.
        const guard = `\n  if (!url.startsWith(${base}) || url.startsWith('//')) return url;`;
        return { code: code + getResolverCode(isServer, resolve, guard), map: null };
      },
    },
  ];
}
