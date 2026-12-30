import type { UserConfig } from 'vite';
import { version } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { createFederationTest } from './helpers/federation';
import type { Files } from './helpers/workspace';

const [major, minor] = version.split('.').map(Number);
const hasChunkImportMap = major > 8 || (major === 8 && minor >= 1);

vi.setConfig({ testTimeout: 60_000 });

type FederationTest = Awaited<ReturnType<typeof createFederationTest>>;

/** Each image has its own width, so that `naturalWidth` tells which file the browser decoded. */
const widths = {
  image: 11,
  glob: 12,
  newUrl: 13,
  publicFile: 14,
  lazy: 15,
  css: 16,
  cssPublicFile: 17,
  inlineCss: 18,
};
const svg = (width: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="5"><rect width="5" height="5"/></svg>`;

const remoteFiles: Files = {
  'index.html':
    '<!doctype html><html><head></head><body><script type="module" src="/main.js"></script></body></html>',
  'main.js': `import { load } from './src/App.js'; import { show } from './src/show.js'; show(load);`,
  'public/public.svg': svg(widths.publicFile),
  'public/css-public.svg': svg(widths.cssPublicFile),
  'src/image.svg': svg(widths.image),
  'src/glob/one.svg': svg(widths.glob),
  'src/new-url.svg': svg(widths.newUrl),
  'src/lazy.svg': svg(widths.lazy),
  'src/css.svg': svg(widths.css),
  'src/inline-css.svg': svg(widths.inlineCss),
  // An empty module, which is valid UTF-8.
  'src/empty.wasm': '\0asm\x01\0\0\0',
  'src/style.css': `
    .css { background-image: url('./css.svg'); }
    .cssPublicFile { background-image: url('/css-public.svg'); }`,
  'src/inline.css': `.inlineCss { background-image: url('./inline-css.svg'); }`,
  'src/linked.css': '.linked { color: rgb(1, 2, 3); }',
  'src/lazy.js': `export { default as lazy } from './lazy.svg';`,
  'src/App.js': `
    import './style.css';
    import image from './image.svg';
    import publicFile from '/public.svg';
    import inlineCss from './inline.css?inline';
    import linkedCss from './linked.css?url';
    import initWasm from './empty.wasm?init';

    const glob = import.meta.glob('./glob/*.svg', { eager: true, query: '?url', import: 'default' });

    const element = (name) => {
      const div = document.createElement('div');
      div.className = name;
      document.body.append(div);
      return getComputedStyle(div);
    };
    const background = (name) => element(name).backgroundImage.slice(5, -2);

    export async function load() {
      document.head.append(Object.assign(document.createElement('style'), { textContent: inlineCss }));
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: linkedCss });
      await new Promise((resolve) => {
        link.onload = link.onerror = resolve;
        document.head.append(link);
      });
      return {
        paths: { image, publicFile },
        images: {
          image,
          publicFile,
          glob: glob['./glob/one.svg'],
          newUrl: new URL('./new-url.svg', import.meta.url).href,
          lazy: (await import('./lazy.js')).lazy,
          css: background('css'),
          cssPublicFile: background('cssPublicFile'),
          inlineCss: background('inlineCss'),
        },
        linkedCss: { href: link.href, color: element('linked').color },
        wasm: await initWasm().then(String, String),
      };
    }`,
  'src/show.js': showSource(),
};

function showSource() {
  return `
    const decode = (src) => new Promise((resolve) => {
      const image = new Image();
      image.onload = image.onerror = () => resolve({ url: image.src, width: image.naturalWidth });
      image.src = src;
    });
    export async function show(load) {
      const { images, ...rest } = await load();
      const names = Object.keys(images);
      const decoded = await Promise.all(names.map((name) => decode(images[name])));
      window.result = { ...rest, images: Object.fromEntries(names.map((name, i) => [name, decoded[i]])) };
    }`;
}

const hostFiles: Files = {
  'main.js': `
    import { show } from './show.js';
    import('remote/App').then(({ load }) => show(load), (error) => { window.result = String(error); });`,
  'show.js': showSource(),
};

const remoteApp = (viteConfig: UserConfig = {}) => ({
  files: remoteFiles,
  viteConfig: { ...viteConfig, build: { assetsInlineLimit: 0, ...viteConfig.build } },
  federation: { name: 'remote', exposes: { './App': './src/App.js' } },
});
const hostApp = (remote: { origin: string; entry?: string }) => ({
  files: hostFiles,
  remotes: { remote },
  federation: { name: 'host' },
});

interface Result {
  paths: Record<string, string>;
  images: Record<string, { url: string; width: number }>;
  linkedCss: { href: string; color: string };
  wasm: string;
}

async function getResult(open: FederationTest['open'], app: { origin: string }) {
  const { page, waitFor } = await open(app);
  await waitFor('window.result');
  return (await page.evaluate('window.result')) as Result;
}

function expectLoadedFrom(result: Result, base: string) {
  const isFromBase = (url: string) => url.startsWith(base);
  expect({
    images: Object.fromEntries(
      Object.entries(result.images).map(([name, { url, width }]) => [
        name,
        isFromBase(url) ? width : url,
      ])
    ),
    linkedCss: isFromBase(result.linkedCss.href) ? result.linkedCss.color : result.linkedCss.href,
    wasm: result.wasm,
  }).toEqual({
    images: widths,
    linkedCss: 'rgb(1, 2, 3)',
    wasm: '[object WebAssembly.Instance]',
  });
}

describe(`URLs of the assets of a remote (Vite ${version})`, () => {
  it.each<[string, UserConfig]>([
    ['the default base', {}],
    ['a relative base', { base: './' }],
    ...(hasChunkImportMap
      ? [['build.chunkImportMap', { build: { chunkImportMap: true } }] as [string, UserConfig]]
      : []),
  ])('point to the remote in a build with %s', async (_name, viteConfig) => {
    const { app, open } = await createFederationTest();
    const remote = await app(remoteApp(viteConfig));
    const host = await app(hostApp(remote));

    expectLoadedFrom(await getResult(open, host), `${remote.origin}/`);
  });

  it('point to the directory of a remote with a base path', async () => {
    const { app, open } = await createFederationTest();
    const remote = await app(remoteApp({ base: '/catalog/', build: { outDir: 'dist/catalog' } }));
    const host = await app(hostApp({ ...remote, entry: 'catalog/remoteEntry.js' }));

    expectLoadedFrom(await getResult(open, host), `${remote.origin}/catalog/`);
  });

  it.each(['/', '/catalog/'])('point to a remote dev server with base %s', async (base) => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp(remoteApp({ base }));
    const host = await devApp(hostApp({ ...remote, entry: `${base.slice(1)}remoteEntry.js` }));

    expectLoadedFrom(await getResult(open, host), `${remote.origin}${base}`);
  });

  it('point to a local remote', async () => {
    const { devApp, localRemote, open } = await createFederationTest();
    await localRemote(remoteApp());
    const host = await devApp({
      files: hostFiles,
      federation: {
        name: 'host',
        remotes: {
          remote: { type: 'module', name: 'remote', entry: 'http://127.0.0.1:9/remoteEntry.js' },
        },
        experiments: { localRemotes: { remote: '../remote' } },
      },
    });

    expectLoadedFrom(await getResult(open, host), `${host.origin}/__mf_remote__/remote/`);
  });

  it.each(['app', 'devApp'] as const)(
    'stay paths on the page of the remote (%s)',
    async (serve) => {
      const test = await createFederationTest();
      const remote = await test[serve](remoteApp());

      const result = await getResult(test.open, remote);
      expect(result.paths).toEqual({
        image: expect.stringMatching(serve === 'app' ? /^\/assets\/image-/ : /^\/src\/image\.svg$/),
        publicFile: '/public.svg',
      });
      expectLoadedFrom(result, `${remote.origin}/`);
    }
  );

  it('point to a remote built with experiments.hostProvidesAllShared', async () => {
    const { app, open, serveFiles } = await createFederationTest();
    const { federation, ...options } = remoteApp();
    const remote = await app({
      ...options,
      federation: { ...federation, experiments: { hostProvidesAllShared: true } },
    });
    const host = await serveFiles({
      'index.html': `<!doctype html><script type="module">
        import { load } from '${remote.origin}/App.js';
        import { show } from './show.js';
        show(load);
      </script>`,
      'show.js': showSource(),
    });

    expectLoadedFrom(await getResult(open, host), `${remote.origin}/`);
  });
});
