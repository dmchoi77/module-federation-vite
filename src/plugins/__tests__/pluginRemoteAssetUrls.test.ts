import type { Rollup, UserConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import { callHook } from '../../utils/__tests__/viteHookHelpers';
import { normalizeModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import type { VitePlugin } from '../../utils/viteTypes';
import pluginRemoteAssetUrls from '../pluginRemoteAssetUrls';

const EXPOSES = { './App': './src/App.js' };

function createPlugin(
  command: 'build' | 'serve',
  config: UserConfig = {},
  plugins: unknown[] = [],
  exposes: Record<string, string> = EXPOSES
) {
  const [plugin] = pluginRemoteAssetUrls(
    normalizeModuleFederationOptions({ name: 'remote', exposes })
  );
  if (plugin) {
    callHook(
      plugin.configResolved,
      {} as never,
      {
        base: '/',
        build: {},
        server: {},
        assetsInclude: (file: string) => /\.(?:svg|txt)$/.test(file),
        ...config,
        command,
        plugins,
      } as never
    );
  }
  return plugin;
}

function transform(plugin: VitePlugin, code: string, id: string, consumer = 'client') {
  const context = { environment: { name: consumer, config: { consumer } } };
  const result = callHook(plugin.transform, context as never, code, id);
  return (result as { code: string } | undefined)?.code;
}

function renderChunk(plugin: VitePlugin, code: string, fileName: string, format = 'es') {
  const result = callHook(
    plugin.renderChunk,
    {} as never,
    code,
    { fileName } as Rollup.RenderedChunk,
    { format } as Rollup.NormalizedOutputOptions,
    {} as never
  );
  return (result as { code: string } | null)?.code;
}

const WRAPPED = '/* @__PURE__ */ __mfAssetUrl';

describe('pluginRemoteAssetUrls', () => {
  it('does nothing in a project without exposes', () => {
    expect(createPlugin('build', {}, [], {})).toBeUndefined();
  });

  it.each<[string, 'build' | 'serve', UserConfig]>([
    ['a relative base', 'build', { base: './' }],
    ['an empty base', 'build', { base: '' }],
    ['an absolute base', 'build', { base: 'https://cdn.example.com/remote/' }],
    ['a base without a protocol', 'build', { base: '//cdn.example.com/remote/' }],
    ['renderBuiltUrl', 'build', { experimental: { renderBuiltUrl: () => undefined } }],
    ['server.origin', 'serve', { server: { origin: 'http://localhost:5176' } }],
  ])('leaves the URLs to a config with %s', (_name, command, config) => {
    const plugin = createPlugin(command, config);
    const url = command === 'build' ? '__VITE_ASSET__a1__' : '/src/logo.svg';
    expect(transform(plugin, `export default "${url}"`, '/src/logo.svg')).toBeUndefined();
  });

  it.each([
    ['/src/logo.svg', 'export default "__VITE_ASSET__a1__$_?x=1__"'],
    ['/logo.svg', 'export default "__VITE_PUBLIC_ASSET__a1b2c3d4__"'],
    ['/src/logo.svg', 'export default import.meta.ROLLDOWN_FILE_URL_a$1_b2'],
    ['/src/a.css?url', 'import "/src/a.css";export default "__VITE_CSS_URL__a1__"'],
    ['/src/a.wasm?init', 'export default opts => initWasm(opts, "__VITE_ASSET__a1__")'],
    ['/src/a.wasm', 'const __vite__wasmUrl = import.meta.ROLLDOWN_FILE_URL_a1'],
  ])('resolves the URL that Vite wrote into %s', (id, code) => {
    const [, url] = /("__VITE\w+[^"]*"|import\.meta\.\S+)\)?$/.exec(code)!;
    expect(transform(createPlugin('build'), code, id)).toBe(
      code.replace(url, () => `${WRAPPED}(${url})`)
    );
  });

  it.each(['build', 'serve'] as const)(
    'resolves the URLs in the CSS of a module (%s)',
    (command) => {
      const url = command === 'build' ? '__VITE_ASSET__a1__' : '/src/a.svg';
      const css = `a { background: url(${url}) } b { background: url("${url}") } c { background: url(#d) }`;
      const code = transform(
        createPlugin(command),
        `export default ${JSON.stringify(css)}`,
        '/src/a.css?inline'
      );
      const evaluate = new Function('__mfAssetUrl', `return ${code!.split('\n')[0].slice(15)}`);
      expect(evaluate((path: string) => `remote:${path}`)).toBe(
        css.replaceAll(url, `remote:${url}`)
      );
    }
  );

  it.each([
    ['/src/worker.js?worker&url', 'export default import.meta.ROLLDOWN_FILE_URL_a1'],
    ['/src/worker.js?worker&url', 'export default "/src/worker.js?worker_file&type=module"'],
    ['/src/path.txt?raw', 'export default "/src/logo.svg"'],
    ['/src/a.css?raw', 'export default "a { background: url(/a.svg) }"'],
    ['/src/route.js', 'export default "/about"'],
    ['/src/logo.svg', 'export default "data:image/svg+xml,%3csvg/%3e"'],
    ['/src/logo.svg', 'export default "//cdn.example.com/logo.svg"'],
  ])('does not change %s with %s', (id, code) => {
    expect(transform(createPlugin('serve'), code, id)).toBeUndefined();
    if (id.includes('worker')) expect(transform(createPlugin('build'), code, id)).toBeUndefined();
  });

  it('does not change the file that a server reads a wasm module from', () => {
    const code = 'export default opts => initWasm("/src/a.wasm", opts)';
    expect(transform(createPlugin('serve'), code, '/src/a.wasm?init', 'ssr')).toBeUndefined();
  });

  it.each([
    ['/src/logo.svg', 'export default "/src/logo.svg"'],
    ['/src/a.css', 'const __vite__css = "a { background: url(/src/a.svg) }"'],
  ])('resolves %s once when a project has several containers', (id, code) => {
    const first = transform(createPlugin('serve'), code, id)!;
    expect(first).toContain('__mfAssetUrl("/src/');
    expect(transform(createPlugin('serve'), first, id)).toBeUndefined();
  });

  it('adds the function to each chunk that needs it, once', () => {
    const plugin = createPlugin('build', { base: '/catalog/' });
    const code = 'const logo = __mfAssetUrl("/catalog/assets/logo.svg");';
    const rendered = renderChunk(plugin, code, 'assets/js/App.js')!;
    expect(rendered).toContain('new URL("../../" + url.slice(9), import.meta.url)');
    expect(renderChunk(plugin, rendered, 'assets/js/App.js')).toBeUndefined();
    expect(renderChunk(plugin, 'const a = 1;', 'assets/js/App.js')).toBeUndefined();
  });

  it('keeps the paths in formats without import.meta', () => {
    expect(
      renderChunk(createPlugin('build'), 'var a = __mfAssetUrl("/a.svg");', 'a.js', 'system')
    ).toBe('var a = ("/a.svg");');
  });

  it.each<[string, unknown, unknown]>([
    ['no options', undefined, { base: '' }],
    ['options', { includeAbsolute: false }, { includeAbsolute: false, base: '' }],
    ['tags', { img: ['src'] }, { tags: { img: ['src'] }, base: '' }],
    ['a base', { base: '/x/' }, { base: '/x/' }],
    ['false', false, false],
  ])('makes Vue templates import their assets in dev, with %s', (_name, configured, expected) => {
    const vue = {
      name: 'vite:vue',
      api: { options: { template: { transformAssetUrls: configured } } },
    };
    createPlugin('serve', {}, [vue]);
    expect(vue.api.options.template.transformAssetUrls).toEqual(expected);
  });
});
