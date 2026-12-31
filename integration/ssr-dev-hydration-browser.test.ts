import { version as viteVersion, type Plugin } from 'vite';
import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { counter, nodeModules, react } from './helpers/react';
import { getFreePort } from './helpers/workspace';

/** Renders the page on the server, as a framework does. */
const ssr: Plugin = {
  name: 'test-ssr',
  configureServer(server) {
    return () => {
      server.middlewares.use(async (req, res, next) => {
        try {
          const { render } = await server.ssrLoadModule('/src/server.jsx');
          const html = `<div id="root">${render()}</div><script type="module" src="/src/client.jsx"></script>`;
          res.setHeader('Content-Type', 'text/html');
          res.end(await server.transformIndexHtml(req.url ?? '/', html));
        } catch (error) {
          next(error);
        }
      });
    };
  },
};

/** The plugin only tells hosts about an edit after these hooks, when the page has already reloaded. */
const slowHook: Plugin = {
  name: 'test-slow-hook',
  hotUpdate: () => new Promise((resolve) => setTimeout(resolve, 1000)),
};

// The plugin supports SSR in dev from Vite 8.
describe.runIf(Number.parseInt(viteVersion, 10) >= 8)('SSR in dev with React', () => {
  it('hydrates what the server rendered after an edit reloads the page', async () => {
    const { devApp, open } = await createFederationTest();
    const options = {
      shared: { react: { singleton: true }, 'react-dom': { singleton: true } },
      dev: { remoteHmr: 'full-reload' },
    } as const;
    const remote = await devApp({
      nodeModules,
      files: { 'index.html': '', ...counter('one') },
      viteConfig: {
        plugins: [await react(), slowHook],
        server: { port: await getFreePort(), strictPort: true },
      },
      federation: { ...options, name: 'catalog', exposes: { './Counter': './src/Counter.jsx' } },
    });
    const host = await devApp({
      nodeModules,
      files: {
        'src/App.jsx': `
          import { Counter } from 'catalog/Counter';
          export const App = () => <main><Counter /></main>;
        `,
        'src/server.jsx': `
          import { renderToString } from 'react-dom/server';
          import { App } from './App.jsx';
          export const render = () => renderToString(<App />);
        `,
        'src/client.jsx': `
          import { hydrateRoot } from 'react-dom/client';
          import { App } from './App.jsx';
          window.recovered = [];
          hydrateRoot(document.getElementById('root'), <App />, {
            onRecoverableError: (error) => window.recovered.push(String(error)),
          });
        `,
      },
      viteConfig: { appType: 'custom', plugins: [await react(), ssr] },
      federation: { ...options, name: 'host' },
      remotes: { catalog: remote },
    });

    const { page, pageErrors, consoleErrors, waitFor } = await open(host);
    const expectHydrated = async (label: string) => {
      await waitFor(`document.querySelector('button')?.textContent.startsWith('${label}')`);
      // Clicks do nothing until React hydrates the button.
      await expect
        .poll(
          async () => {
            await page.click('button');
            return page.textContent('button');
          },
          { timeout: 15_000 }
        )
        .toMatch(new RegExp(`^${label} [1-9]`));
      // Has an error if the server rendered something else than the browser.
      expect(await page.evaluate('window.recovered')).toEqual([]);
    };

    await expectHydrated('one');
    await remote.writeFiles(counter('two'));
    await expectHydrated('two');
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, 90_000);
});
