/**
 * The request pipeline of a pp-dev dev server, built once for both servers: the Vite plugin
 * (`pp-dev`) mounts it on Vite's Connect app, `pp-dev next` runs it on its raw http server before
 * Next.js. Each used to assemble its own copy, and the copies had drifted: the index regexp, the
 * `appBase` and `base` the page-data load got, where pp-dev's own routes were mounted, the error
 * handling (§7.3 #2, #6, #7 of the improvement proposals).
 */
import type { Application } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Connect, ViteDevServer } from 'vite';
import { MiAPI } from './pp.middleware.js';
import { initPPRedirect } from './pp-redirect.middleware.js';
import { initProxyCache, useMiEnvironment } from './proxy-cache.middleware.js';
import proxyPassMiddleware from './proxy-pass.middleware.js';
import { initLoadPPData } from './load-pp-data.middleware.js';
import { initRewriteResponse, type RewriteResponseOptions } from './rewrite-response.middleware.js';
import { createRequestCaptureMiddleware } from './request-capture.middleware.js';
import { registerInspectorRoutes, INSPECTOR_PATH } from './request-inspector.js';
import { RequestStore } from './request-store.js';
import { createUserHostGuard } from './user-registry.js';
import { ENVIRONMENT_API_PATH } from './environment-route.js';
import { createSessionCookieMiddleware } from './session-cookie.middleware.js';
import { createDevPanelAssetMiddleware } from './dev-panel.js';
import { createLogger } from './logger.js';
import { colors } from './helpers/color.helper.js';
import { VARIABLES_EDITOR_PATH } from './variables-editor.js';
import {
  type ChainMiddleware,
  endUnhandledInternalRequest,
  getIndexPageRegExp,
  getMiAPIOptions,
  getProxyIgnore,
  resolveProxyCacheTtl,
} from './dev-server-setup.js';

/** How the page that goes to the browser is rewritten: which responses, and into what. */
export interface PageRewrite {
  /** By the request URL; the response's type can still rule it out (`contentType`). */
  predicate: (url: string, req: IncomingMessage) => boolean;
  transform: (response: Buffer, req: IncomingMessage) => Buffer;
  contentType?: RewriteResponseOptions['contentType'];
}

export interface MiddlewareChainOptions {
  /** The app's base path, as the server knows it (`/pl/<name>` or `/pl/<name>/`); the chain uses it with a trailing slash. */
  base: string;
  templateName: string;
  /** pp-dev's own routes (`/@api/*`, the inspector and editor pages); the caller registers more on it. */
  internalServer: Application;
  /** MI; without it the chain has no proxy, no page data and no rewrite. */
  backendBaseURL?: string;
  /** The named MI environment (`envs`) `backendBaseURL` is of; `undefined` for the top-level one. */
  envName?: string;
  /** The browser's name of the MI session cookie (see `session-cookie.middleware.ts`). @default MI's own */
  sessionCookieName?: string;
  mi: {
    appId?: number;
    templateLess: boolean;
    miHudLess: boolean;
    disableSSLValidation: boolean;
    v7Features: boolean;
    personalAccessToken?: string;
  };
  inspector: { enabled: boolean; maxMemory: number; captureLimit: number };
  proxy: {
    cache: boolean;
    cacheTtl: unknown;
    /** Paths never sent to MI, besides pp-dev's and Vite's own and the page itself. */
    ignore?: string[];
    /** Gets the proxy cache as `cache`, where a server is there to take it. */
    devServer?: ViteDevServer;
  };
  /** Serve the dev panel's `client.js` / `client.css` from the chain (Vite serves them itself). */
  devPanelAssets?: boolean;
  /** The page rewrite, given the MI client and MI's host (for rewriting MI's URLs to the dev server's). */
  rewrite: (mi: MiAPI, baseUrlHost: string) => PageRewrite;
}

export interface MiddlewareChain {
  /** Every middleware but the rewrite, in order: the chain of a page request. */
  main: ChainMiddleware[];
  /** What a request for a bundler's own file goes through (`/_next/*`): no proxy, no page data. */
  essential: ChainMiddleware[];
  /** Runs last, over the response the renderer gives; `null` without a backend. */
  rewrite: ChainMiddleware | null;
  mi: MiAPI | null;
  /** The proxy cache's TTL in ms, or `null` when the cache is off. */
  proxyCacheTtl: number | null;
}

/** The Connect middlewares take Connect's request; the chain gives them the raw one, which they read alike. */
const asChain = (middleware: Connect.NextHandleFunction): ChainMiddleware => middleware as unknown as ChainMiddleware;

/**
 * Builds the chain. In order: the user-host guard (a user host with no saved user behind it gets
 * nothing), the Request Inspector's capture, pp-dev's redirects, the dev panel's assets, pp-dev's
 * own routes, the proxy cache, the page-data load, the proxy to MI; the rewrite apart, as the last
 * one. The parts without a backend: the capture, the redirects and pp-dev's own routes.
 */
export function createMiddlewareChain(options: MiddlewareChainOptions): MiddlewareChain {
  const { templateName, internalServer, backendBaseURL, inspector, proxy } = options;
  // Vite's base ends with a slash, Next's basePath doesn't, and the index regexp matches the base
  // literally: under `pp-dev next` it never matched the page's path (the redirect middleware adds
  // the slash first), so the page data was loaded for document navigations only, and a fetch of
  // the page got it with its variables unsubstituted.
  const base = options.base.endsWith('/') ? options.base : `${options.base}/`;
  const main: ChainMiddleware[] = [];
  const essential: ChainMiddleware[] = [];

  if (backendBaseURL) {
    // First: everything after it, pp-dev's routes included, sees the session under MI's name.
    const sessionCookie = asChain(createSessionCookieMiddleware(options.sessionCookieName));

    main.push(sessionCookie);
    essential.push(sessionCookie);

    // But for the MI environment the server works with: after a switch to another MI instance, a tab
    // on the host of a user that instance doesn't have asks it to learn the switch and reload.
    // The users of this chain's MI instance only: a dev server for another one may have set them up
    // since (a switch, PP-4840), and this one still answers requests for a moment.
    const guard = createUserHostGuard(undefined, backendBaseURL);
    const userHostGuard = asChain((req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
      if ((req.url ?? '').split('?')[0] === ENVIRONMENT_API_PATH) {
        next();

        return;
      }

      guard(req, res, next);
    });

    main.push(userHostGuard);
    essential.push(userHostGuard);
  }

  if (inspector.enabled) {
    const reqStore = new RequestStore(inspector.maxMemory);

    registerInspectorRoutes(internalServer, reqStore, inspector.captureLimit);
    main.push(asChain(createRequestCaptureMiddleware(reqStore, inspector.captureLimit)));
  }

  const redirect = asChain(initPPRedirect(base, templateName));

  main.push(redirect);
  essential.push(redirect);

  if (options.devPanelAssets) {
    const devPanelAssets = createDevPanelAssetMiddleware(base);

    main.push(devPanelAssets);
    essential.push(devPanelAssets);
  }

  // pp-dev's own routes, before the page-data load and the proxy: with a base of `/` the inspector
  // page counted as a navigation into the app, and MI being down kept it from opening. Only their
  // paths go to the Express app: mounted for every path, its body parsers would read a request's
  // body before the proxy could pipe it to MI (which then waited for one and answered 408). And
  // through a wrapper, not the app itself: Vite sets a `.route` string on what it mounts, which
  // overwrote Express's `app.route()`, and a route registered after that crashed. Express calls
  // back when no route matched or one failed; the callback ends the request.
  if (inspector.enabled || backendBaseURL) {
    const internal: ChainMiddleware = (req, res, next) => {
      const url = req.url ?? '';

      if (url.startsWith('/@api/') || url.startsWith(INSPECTOR_PATH) || url.startsWith(VARIABLES_EDITOR_PATH)) {
        internalServer(req as never, res as never, (error?: unknown) => endUnhandledInternalRequest(res, error));

        return;
      }

      next();
    };

    main.push(internal);
    essential.push(internal);
  }

  let mi: MiAPI | null = null;
  let proxyCacheTtl: number | null = null;
  let rewrite: ChainMiddleware | null = null;

  if (backendBaseURL) {
    if (base === '/') {
      createLogger().warn(
        colors.yellow(
          "⚠️  The app's base is '/': MI's paths can't be told from the app's files, so nothing is proxied to MI. Give the app a base path (withPPDev() does, from app.name).",
        ),
      );
    }

    // Whether or not the proxy cache is on: the page data is cached apart, and dropped with it.
    const environment = useMiEnvironment({ name: options.envName, url: backendBaseURL, appId: options.mi.appId });

    const miConfig = getMiAPIOptions(backendBaseURL, options.mi);

    mi = new MiAPI(backendBaseURL, miConfig);

    if (proxy.cache) {
      proxyCacheTtl = resolveProxyCacheTtl(proxy.cacheTtl);
      main.push(asChain(initProxyCache({ devServer: proxy.devServer, ttl: proxyCacheTtl, environment })));
    }

    // Before the proxy, so the v7 internal page name is there for the `/data/page/` rewrites.
    // `appBase`: only a navigation into the app loads the page data, not MI's own `/login`;
    // `base`: where a v7 page goes after MI turned its data load down.
    main.push(
      asChain(
        initLoadPPData(getIndexPageRegExp(base), mi, {
          ...options.mi,
          base,
          appBase: base,
        }),
      ),
    );

    main.push(
      asChain(
        proxyPassMiddleware({
          devServer: proxy.devServer,
          baseURL: backendBaseURL,
          proxyIgnore: [...getProxyIgnore(base), ...(proxy.ignore ?? [])],
          disableSSLValidation: options.mi.disableSSLValidation,
          miAPI: mi,
          templateName,
        }),
      ),
    );

    const page = options.rewrite(mi, new URL(backendBaseURL).host);

    rewrite = asChain(
      initRewriteResponse(
        (url, req) => page.predicate(url, req),
        (response, req) => page.transform(response, req),
        page.contentType ? { contentType: page.contentType } : {},
      ),
    );
  }

  return { main, essential, rewrite, mi, proxyCacheTtl };
}

/** Mounts the chain on Vite's Connect app; the rewrite is for the plugin's post hook. */
export function mountMiddlewareChain(server: Pick<ViteDevServer, 'middlewares'>, chain: MiddlewareChain): void {
  for (const middleware of chain.main) {
    server.middlewares.use(middleware as unknown as Connect.NextHandleFunction);
  }
}

export type { ServerResponse };
