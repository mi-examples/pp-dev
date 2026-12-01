import axios, { Axios, type AxiosError } from 'axios';
import http from 'node:http';
import https from 'node:https';
import { getJSDOM } from './helpers/jsdom.helper.js';
import {
  AssetsAPI,
  Page,
  PageAPI,
  AssetsV7API,
  PageTemplateAPI,
  PageVariableAPI,
  PageVariableTagEntry,
} from '../api/index.js';
import { isUnavailableJsonApiError } from '../api/unavailable-json-api.js';
import { createLogger } from './logger.js';
import { colors, getTokenErrorInfo, logTokenError } from './helpers/index.js';
import { MI_SESSION_COOKIE, getRequestCookie } from './helpers/cookie.helper.js';
import { originalSession, type OriginalSessionView } from './original-session.js';
import { withSessionCookie, withoutSessionCookie } from './session-users.js';
import { Logger } from 'vite';

export type Headers = Record<string, string | undefined>;

export interface MiAPIOptions {
  appId?: number;
  headers?: Headers;
  templateLess: boolean;
  disableSSLValidation?: boolean;
  v7Features?: boolean;
  personalAccessToken?: string;
}

export const TEMPLATE_PAGE_NAME = '[DEV PAGE. DO NOT DELETE]';

// Performance optimization: Connection pool for axios instances
const axiosInstanceCache = new Map<string, Axios>();

const watchedAxiosInstances = new WeakSet<Axios>();

/**
 * Has the original user's MI session (PP-4602) checked when MI refuses a call sent with it (a 401 or
 * 412): it may have ended while you worked on another host. Once per axios instance, which the
 * MiAPIs of one MI share.
 */
function watchRefusedSessions(instance: Axios, login: OriginalSessionView): void {
  if (watchedAxiosInstances.has(instance)) {
    return;
  }

  watchedAxiosInstances.add(instance);

  instance.interceptors?.response?.use(undefined, (error: unknown) => {
    const { response, config } = (error ?? {}) as AxiosError;

    if (response?.status === 401 || response?.status === 412) {
      const cookie = config?.headers?.get?.('cookie');

      login.recheck(typeof cookie === 'string' ? getRequestCookie(cookie, MI_SESSION_COOKIE) : undefined);
    }

    return Promise.reject(error);
  });
}

export class MiAPI {
  #headers: Headers;

  /**
   * The login on localhost as this MI instance sees it: a MiAPI of a dev server replaced by one for
   * another instance (PP-4840) sends its calls without that instance's session.
   */
  readonly #login: OriginalSessionView;

  readonly #axios: Axios;

  #pageTemplate: string | null = null;

  #pageTitle!: string;

  #pageVars: { name: string; value: string }[];

  /** Whether {@link #pageVars} holds the page's values yet (they are loaded with the page data). */
  #pageVarsLoaded = false;

  /** See `#getPageVarReplacements()`. */
  #pageVarReplacements: {
    vars: { name: string; value: string }[];
    replacements: { regExp: RegExp; value: string }[];
  } | null = null;

  /** See `#getPageShell()`. */
  #pageShell: { template: string | null; title: string; before: string; after: string } | null = null;

  #v7Features!: boolean;

  #personalAccessToken!: string | undefined;

  #isV710OrHigher!: boolean;

  #templateLoaded: Promise<boolean>;
  #templateLoadedResolve!: (value: boolean) => void;

  public internalPageName: string | undefined;

  private appId?: number;
  private templateLess?: boolean;

  private assetsApi: AssetsAPI;
  private pageApi: PageAPI;
  private pageTemplateApi: PageTemplateAPI;
  private pageVariableApi: PageVariableAPI;

  private logger: Logger;

  constructor(baseURL: string, opts?: MiAPIOptions) {
    const {
      headers = {},
      appId,
      templateLess = true,
      disableSSLValidation = false,
      v7Features = false,
      personalAccessToken,
    } = opts || {};

    this.#headers = headers;
    this.#login = originalSession.for(baseURL);

    this.#pageVars = [];
    this.#pageTitle = '';

    this.#v7Features = v7Features;
    this.#personalAccessToken = personalAccessToken;
    this.#isV710OrHigher = false;

    this.#templateLoaded = Promise.resolve(false);

    // Performance optimization: Use cached axios instance
    const cacheKey = `${baseURL}:${disableSSLValidation}`;

    if (axiosInstanceCache.has(cacheKey)) {
      this.#axios = axiosInstanceCache.get(cacheKey)!;
    } else {
      // TLS is relaxed for this client only: not through `NODE_TLS_REJECT_UNAUTHORIZED` or
      // `axios.defaults`, which would turn certificate checks off for every HTTPS call in the process.
      // The proxy relaxes its own through `secure`.
      const httpsAgent = new https.Agent({
        // Axios http adapter registers `socket.on('error', …)` per request; concurrent
        // requests on one keep-alive TLS socket stack listeners and trigger MaxListenersExceededWarning.
        keepAlive: false,
        ...(disableSSLValidation ? { rejectUnauthorized: false } : {}),
      });

      this.#axios = axios.create({
        baseURL,
        headers,
        timeout: 30000,
        maxRedirects: 5,
        httpAgent: new http.Agent({ keepAlive: false }),
        httpsAgent,
      });

      axiosInstanceCache.set(cacheKey, this.#axios);
    }

    watchRefusedSessions(this.#axios, this.#login);

    this.appId = appId;
    this.templateLess = templateLess;

    this.assetsApi = new (!v7Features ? AssetsAPI : AssetsV7API)(this.#axios);
    this.pageApi = new PageAPI(this.#axios);
    this.pageTemplateApi = new PageTemplateAPI(this.#axios);
    this.pageVariableApi = new PageVariableAPI(this.#axios);

    this.logger = createLogger();
  }

  async isTemplateLoaded() {
    return this.#templateLoaded;
  }

  get isV710OrHigher() {
    return this.#isV710OrHigher;
  }

  get v7Features(): boolean {
    return this.#v7Features;
  }

  /** The page this dev server serves (`app.id`), when the config names one. */
  get pageId(): number | undefined {
    return this.appId;
  }

  #clearHeaders(headers: Headers) {
    const obj = Object.assign({}, headers, {
      host: undefined,
      referer: undefined,
    });

    Object.keys(obj).forEach((key) => obj[key] === undefined && delete obj[key]);

    // Stored before the token is added: a token the caller sent stays, but the one added here must
    // not outlive `personalAccessToken` (a regular token login clears it), or every later call
    // would still go as its owner.
    this.#headers = { ...obj };

    if (!obj.authorization && this.#personalAccessToken) {
      obj.authorization = `Bearer ${this.#personalAccessToken}`;
    }

    return this.#withOriginalSession(obj);
  }

  /**
   * Without an API token, the original user is whoever is logged in on the main host (PP-4602): its
   * MI session, which the proxy follows, goes in place of the one the headers carry (none from a
   * saved user's host, see load-pp-data), so the dev panel works as you on any host. Added to a
   * copy: the stored headers must not keep a session after it ends.
   */
  #withOriginalSession(headers: Headers): Headers {
    if (headers.authorization || this.#personalAccessToken) {
      return headers;
    }

    const session = this.#login.session;

    if (session) {
      return { ...headers, cookie: withSessionCookie(headers.cookie, session) };
    }

    // Once the login ended, headers kept from an earlier page load on localhost may still carry a
    // session of it: that one must not stand in for a new login. A session of another host's own
    // (an IP address, a custom domain) is left alone.
    const carried = getRequestCookie(headers.cookie, MI_SESSION_COOKIE);

    if (carried === undefined || !this.#login.hasLeft(carried)) {
      return headers;
    }

    const { cookie: _cookie, ...rest } = headers;
    const otherCookies = withoutSessionCookie(headers.cookie);

    return otherCookies ? { ...rest, cookie: otherCookies } : rest;
  }

  /**
   * The headers the dev panel's own MI calls go with (sync, credentials check): the ones the last
   * page data load stored, with the personal access token attached. Attached here too, not only by
   * the load, since there may have been none yet: a dev server restarted in process serves the page
   * from the load the previous MiAPI made, and a sync right after went to MI with no token at all.
   */
  #ownHeaders(): Headers {
    return this.#clearHeaders(this.#headers);
  }

  #escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
  }

  get personalAccessToken(): string | undefined {
    return this.#personalAccessToken;
  }

  set personalAccessToken(token: string | undefined) {
    this.#personalAccessToken = token;
  }

  private get localTemplateHTML() {
    return /* HTML */ `<!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <title>%%PAGE TITLE%%</title>
          <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
          <meta name="theme-color" content="rgba(255, 255, 255, 1)" />
          <link rel="shortcut icon" type="image/x-icon" sizes="any" href="/img/favicon/favicon.ico" />
          <link rel="icon" type="image/png" sizes="16x16" href="/img/favicon/favicon-16x16.png" />
          <link rel="icon" type="image/png" sizes="32x32" href="/img/favicon/favicon-32x32.png" />
          <link rel="icon" type="image/png" sizes="48x48" href="/img/favicon/favicon-48x48.png" />
          <meta name="msapplication-config" content="/auth/browserconfig.xml" />
          <link rel="apple-touch-icon" sizes="180x180" href="/img/favicon/apple-touch-icon.png" />
          <link rel="manifest" href="/auth/site.webmanifest" />
          <link rel="manifest" href="/auth/manifest.json" />
          <link rel="stylesheet" type="text/css" href="/auth/theme-vars.css" />
          <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <script src="/js/libs/underscore-latest.min.js" charset="utf-8"></script>
          <script src="/js/jquery/jquery-latest.min.js" charset="utf-8"></script>
          <script src="/js/application/rating_component.js" charset="utf-8"></script>
        </head>
        <body>
          <div id="mi-react-root"></div>
          <script src="/auth/info.js"></script>
          <script src="/js/main.js" defer></script>
          <link rel="stylesheet" href="/css/main.css" />
        </body>
      </html>` as const;
  }

  /**
   * Get page template
   * @param headers
   */
  async getPageTemplate(headers: Headers) {
    if (!(await this.#templateLoaded) && !this.#pageTemplate) {
      this.#templateLoaded = new Promise((resolve) => {
        this.#templateLoadedResolve = resolve;
      });
    }

    if (this.#pageTemplate) {
      return Promise.resolve(this.#pageTemplate);
    }

    if (typeof this.templateLess === 'undefined') {
      this.templateLess = false;
    }

    if (this.#v7Features) {
      const page = await this.pageApi
        .get(this.appId!, this.#clearHeaders(headers))
        .then((response) => {
          this.logger.info(colors.green('Page fetched'));

          return response;
        })
        .catch(async (e) => {
          this.#templateLoadedResolve(false);

          // Auth still valid but HTML/non-JSON body — do not replace with app.id/access error
          if (isUnavailableJsonApiError(e)) {
            throw e;
          }

          if (await this.pageApi.checkAuth(this.#clearHeaders(headers))) {
            this.logger.error(colors.red(`Error fetching page data: ${e.message}\n${e.stack}`));

            throw new Error(
              'The current user does not have access to this page. ' +
                'Check your configuration to ensure app.id is correct.',
            );
          } else {
            throw e;
          }
        });

      if (typeof page.template_id !== 'undefined') {
        this.#isV710OrHigher = true;
      }

      this.internalPageName = page.internal_name;

      this.#pageTemplate = this.localTemplateHTML;

      this.#pageTemplate = this.#pageTemplate.replace(/%%PAGE TITLE%%/g, page.name || 'Local template');

      this.logger.info(colors.green('Local page template fetched'));

      this.#templateLoadedResolve(true);

      return this.#pageTemplate;
    }

    const pageList = await this.pageApi
      .getAll(this.#clearHeaders(headers))
      .then((response) => {
        this.logger.info(colors.green('Page list fetched'));

        return response;
      })
      .catch(async (e) => {
        this.#templateLoadedResolve(false);

        if (await this.pageApi.checkAuth(this.#clearHeaders(headers))) {
          this.logger.error(colors.red(`Error fetching page list: ${e.message}\n${e.stack}`));

          throw new Error('Current user does not have access to page list');
        } else {
          throw e;
        }
      });

    let page = pageList.find((p) => p.name === TEMPLATE_PAGE_NAME);

    if (!page) {
      this.logger.warn(colors.yellow('Creating dev page template...'));

      page = await this.pageApi
        .create(
          {
            enabled: 'Y',
            name: TEMPLATE_PAGE_NAME,
            internal_name: 'dev-page-template',
            visible_in_homepage: 'Y',
          },
          this.#clearHeaders(headers),
        )
        .then((response) => {
          this.logger.info(colors.green('Dev page created'));

          return response;
        })
        .catch((e) => {
          this.logger.error(colors.red(`Error creating dev page: ${e.message}`));

          this.#templateLoadedResolve(false);

          throw new Error(
            `Error when creating dev page.
            That can be caused by missing permissions or page with name "${TEMPLATE_PAGE_NAME}" already exists`,
          );
        });
    }

    return await this.pageApi
      .getPageContent(page.internal_name, this.#clearHeaders(headers))
      .then((response) => {
        this.#pageTemplate = response;

        return response;
      })
      .then((response) => {
        this.#templateLoadedResolve(true);

        this.logger.info(colors.green('Page template fetched'));

        return response;
      })
      .catch((e) => {
        this.#templateLoadedResolve(false);

        this.logger.error(colors.red(`Error fetching page template: ${e.message}`));

        throw new Error('Error fetching page template');
      });
  }

  /**
   * Get page template variables
   *
   * @param pageId
   * @param headers
   */
  async getPageVariables(pageId: number, headers: Headers) {
    if (typeof this.appId === 'undefined') {
      this.appId = pageId;
      this.templateLess = false;
    }

    this.#pageTemplate = await this.getPageTemplate(headers);

    return await this.pageApi
      .get(pageId, this.#clearHeaders(headers))
      .then((response) => {
        const { tags = '[]', name, template } = response;

        if (template && tags) {
          const parsed = JSON.parse(tags) as { name: string; value: string }[];

          this.#pageVars = parsed;
          this.#pageVarsLoaded = true;
          this.#pageTitle = name;

          return parsed;
        }

        this.#pageVars = [];
        this.#pageVarsLoaded = true;
        this.#pageTitle = name;

        return [];
      })
      .catch((reason) => {
        this.logger.error(colors.red(`Error fetching page variables: ${reason.message}`));

        if (reason.response?.status === 404) {
          throw new Error(`Portal Page with id "${pageId}" not found on instance ${this.#axios.getUri()}`);
        }

        if (reason.response?.status === 401) {
          this.logger.warn(`Unauthorized error: ${reason}`);

          throw new Error(
            `Current user does not have access to page with id "${pageId}" on instance ${this.#axios.getUri()}`,
          );
        }

        throw reason;
      });
  }

  /**
   * Get the page's live variable values via the dedicated `/api/page_variable` endpoint,
   * looked up by numeric page id (`page_id`) rather than `internal_name` — this skips the
   * extra page lookup that resolving `internal_name` would otherwise require.
   * Independent from `getPageVariables()`/`#pageVars` (used for `[VarName]` HTML substitution).
   *
   * @param headers
   */
  async getLivePageVariables(headers: Headers = this.#headers): Promise<PageVariableTagEntry[]> {
    if (typeof this.appId === 'undefined') {
      throw new Error('Cannot fetch live page variables before the page ID is known');
    }

    const pageId = this.appId;
    const start = Date.now();

    this.logger.info(colors.cyan(`[page-variables] Fetching live variables for page ID ${pageId} (page_id lookup)`));

    const tags = await this.pageVariableApi.getById(pageId, this.#clearHeaders(headers));

    this.logger.info(
      colors.green(
        `[page-variables] Fetched ${tags.length} live variable(s) for page ID ${pageId} in ${Date.now() - start}ms`,
      ),
    );

    return tags;
  }

  /**
   * Write page variable values back to MI via the dedicated `/api/page_variable` endpoint,
   * looked up by numeric page id (`page_id`) rather than `internal_name`.
   *
   * @param tags
   * @param headers
   */
  async applyPageVariables(tags: PageVariableTagEntry[], headers: Headers = this.#headers): Promise<void> {
    if (typeof this.appId === 'undefined') {
      throw new Error('Cannot apply page variables before the page ID is known');
    }

    const pageId = this.appId;
    const start = Date.now();

    this.logger.info(
      colors.cyan(`[page-variables] Applying ${tags.length} variable(s) to page ID ${pageId} (page_id lookup)`),
    );

    await this.pageVariableApi.updateById(pageId, tags, this.#clearHeaders(headers));

    this.logger.info(
      colors.green(`[page-variables] Applied variables to page ID ${pageId} in ${Date.now() - start}ms`),
    );
  }

  /**
   * List every portal page (`/api/page`) — used by the Variables Editor's "import values from
   * another page" picker to offer candidate source pages.
   *
   * @param headers
   */
  async listPages(headers: Headers = this.#headers): Promise<Page[]> {
    return this.pageApi.getAll(this.#clearHeaders(headers));
  }

  /**
   * Get another page's live variable values via `/api/page_variable`, by numeric page id.
   * Unlike `getLivePageVariables()`, this deliberately does not touch `this.appId` — it's for
   * reading a *different* page's values (e.g. to import from), not the current page's.
   *
   * @param pageId
   * @param headers
   */
  async getPageVariablesFor(pageId: number, headers: Headers = this.#headers): Promise<PageVariableTagEntry[]> {
    return this.pageVariableApi.getById(pageId, this.#clearHeaders(headers));
  }

  /**
   * The page variable values the dev server substitutes for `[VarName]` in the page it serves (to
   * every user), as last loaded from MI; `null` for a templateLess page or before they are loaded.
   * They can lag behind MI: they are reloaded with the page data, by {@link reloadPageVariables}.
   */
  get localPageVariables(): { name: string; value: string }[] | null {
    if (this.templateLess || !this.#pageVarsLoaded) {
      return null;
    }

    return this.#pageVars.map(({ name, value }) => ({ name, value }));
  }

  /** Whether this page has no associated template — no `__template_variables.json`, no page variables. */
  get isTemplateLess(): boolean {
    return !!this.templateLess;
  }

  /**
   * Force-refetch the page's live variable values (and title) right now, bypassing whatever
   * request-level cache normally gates re-fetching (see `load-pp-data.middleware.ts`'s 3-minute
   * page-data cache). Used by the dev panel's "Reload variables" button so `[VarName]`
   * substitution in `buildPage()` reflects a just-saved value without waiting for that cache to
   * expire or restarting the dev server. No-op (returns `null`) for templateLess pages or before
   * `appId` is known (nothing to reload yet).
   *
   * @param headers
   */
  async reloadPageVariables(headers: Headers = this.#headers): Promise<{ name: string; value: string }[] | null> {
    if (this.templateLess || typeof this.appId === 'undefined') {
      return null;
    }

    return this.getPageVariables(this.appId, headers);
  }

  /**
   * Get page info
   *
   * @param pageId
   * @param headers
   */
  async getPageInfo(pageId: number, headers: Headers) {
    if (typeof this.appId === 'undefined') {
      this.appId = pageId;
    }

    const clearHeaders = this.#clearHeaders(headers);
    const pageIdToFetch = this.appId!;

    try {
      if (this.#v7Features) {
        return await this.#fetchV7Page(pageIdToFetch, clearHeaders);
      }

      return await this.#fetchLegacyPage(pageIdToFetch, clearHeaders);
    } catch (error) {
      this.#handlePageFetchError(error, pageIdToFetch);
    }
  }

  /**
   * Fetch page data for v7 features
   */
  async #fetchV7Page(pageId: number, headers: Headers) {
    const page = await this.pageApi.get(pageId, headers);

    this.logger.info(colors.green('Page fetched'));

    if (typeof page.template_id !== 'undefined') {
      this.#isV710OrHigher = true;
    }

    this.internalPageName = page.internal_name;

    return page;
  }

  /**
   * Fetch page data for legacy features
   */
  async #fetchLegacyPage(pageId: number, headers: Headers) {
    return await this.pageApi.get(pageId, headers);
  }

  /**
   * Handle page fetch errors with appropriate error messages
   */
  #handlePageFetchError(error: any, pageId: number) {
    if (isUnavailableJsonApiError(error)) {
      throw error;
    }

    if (this.#v7Features && error.message?.includes('access')) {
      throw new Error(
        'The current user does not have access to this page. ' +
          'Check your configuration to ensure app.id is correct.',
      );
    }

    if (error.response?.status === 404) {
      throw new Error(`Portal Page with id "${pageId}" not found on instance ${this.#axios.getUri()}`);
    }

    if (error.response?.status === 401) {
      this.logger.error(
        colors.red(`Current user does not have access to page with id "${pageId}" on instance ${this.#axios.getUri()}`),
      );
    }

    // Re-throw the original error if it doesn't match any specific cases
    throw error;
  }

  /**
   * Build page with variables
   *
   * @param content
   * @param miHudLess
   */
  buildPage(content: string | Buffer, miHudLess = false) {
    let result = typeof content === 'string' ? content : content.toString('utf-8');

    for (const { regExp, value } of this.#getPageVarReplacements()) {
      result = result.replace(regExp, () => value);
    }

    if (miHudLess) {
      const JSDOM = getJSDOM();

      return new JSDOM(result).serialize();
    }

    const { before, after } = this.#getPageShell();

    return before + result + after;
  }

  /** {@link buildPage}'s `[VarName]` substitutions, compiled once for each loaded set of variables. */
  #getPageVarReplacements(): { regExp: RegExp; value: string }[] {
    if (this.#pageVarReplacements?.vars !== this.#pageVars) {
      this.#pageVarReplacements = {
        vars: this.#pageVars,
        replacements: this.#pageVars.map(({ name, value }) => ({
          regExp: new RegExp(`\\[${this.#escapeRegExp(name)}\\]`, 'g'),
          value,
        })),
      };
    }

    return this.#pageVarReplacements.replacements;
  }

  /**
   * The page template with the page's title, split where {@link buildPage} puts the page's content.
   * Parsing and serializing the template takes a DOM, so it is done once for each template and title,
   * not on every page load.
   */
  #getPageShell(): { before: string; after: string } {
    const template = this.#pageTemplate;
    const title = this.#pageTitle;

    if (this.#pageShell?.template === template && this.#pageShell.title === title) {
      return this.#pageShell;
    }

    const JSDOM = getJSDOM();
    const dom = new JSDOM(template!);
    const { document } = dom.window;
    const placeholderText = '%%PLACEHOLDER%%';
    const placeholder = document.createElement('div');

    placeholder.innerHTML = placeholderText;

    const container = document.querySelector('.main-side');

    if (container) {
      const scripts = container.querySelectorAll('script');

      if (scripts.length) {
        container.insertBefore(placeholder, scripts.item(scripts.length - 1));
      } else {
        container.append(placeholder);
      }
    } else {
      const container = document.createElement('div');

      container.append(placeholder);

      document.body.append(container);
    }

    const head = document.querySelector('head')!;
    const titleElement = head.querySelector('title');

    if (titleElement) {
      titleElement.text = title;
    } else {
      const titleEl = document.createElement('title');

      titleEl.textContent = title;
      head.appendChild(titleEl);
    }

    const serializedDom = dom.serialize();
    const match = new RegExp(`<div>\\s*${placeholderText}\\s*<\\/div>`, 'i').exec(serializedDom)!;

    this.#pageShell = {
      template,
      title,
      before: serializedDom.slice(0, match.index),
      after: serializedDom.slice(match.index + match[0].length),
    };

    return this.#pageShell;
  }

  async getAssets() {
    if (this.appId) {
      const headers = this.#ownHeaders();

      if (this.templateLess) {
        return await this.assetsApi.downloadPageAssets(this.appId, headers);
      } else {
        const pageInfo = await this.pageApi.get(this.appId, headers);

        if (this.#isV710OrHigher) {
          const templateInfo = await this.pageTemplateApi.get(pageInfo.template_id!, headers);

          return await this.assetsApi.downloadTemplateAssets(templateInfo.id, headers);
        } else {
          if (pageInfo.template) {
            return await this.assetsApi.downloadTemplateAssets(pageInfo.template, headers);
          }
        }
      }
    }
  }

  async updateAssets(assets: Buffer) {
    if (this.appId) {
      const headers = this.#ownHeaders();

      if (this.templateLess) {
        return await this.assetsApi.uploadPageAssets(this.appId, assets, headers);
      } else {
        const pageInfo = await this.pageApi.get(this.appId, headers);

        if (this.#isV710OrHigher) {
          const templateInfo = await this.pageTemplateApi.get(pageInfo.template_id!, headers);

          return await this.assetsApi.uploadTemplateAssets(templateInfo.id, assets, headers);
        } else {
          if (pageInfo.template) {
            return await this.assetsApi.uploadTemplateAssets(pageInfo.template, assets, headers);
          }
        }
      }
    }
  }

  /**
   * Validate if the current token/credentials are still valid
   * @param headers Optional headers to use for validation
   * @returns Promise<boolean> - true if valid, false if invalid
   */
  async validateCredentials(headers?: Headers): Promise<{ isValid: boolean; error?: string; code?: string }> {
    try {
      const testHeaders = headers ? this.#clearHeaders(headers) : this.#ownHeaders();

      // Try to make a simple API call to validate credentials
      await this.get('/api/user', testHeaders, true);

      return { isValid: true };
    } catch (error: any) {
      const errorInfo = getTokenErrorInfo(error);

      return {
        isValid: false,
        error: errorInfo.userFriendlyMessage,
        code: errorInfo.code,
      };
    }
  }

  /**
   * @param options.quiet Don't log a refused request: for a check whose refusal is an answer (whose
   *   token or session this is), where "API request failed" and the advice to refresh a token read as
   *   if the developer's own token had failed.
   */
  async get<T extends any = any>(
    path: string,
    headers?: Record<string, any>,
    cleanup = false,
    options: { quiet?: boolean } = {},
  ) {
    const normalizedHeaders = cleanup ? headers : Object.assign({}, this.#clearHeaders(this.#headers), headers);

    try {
      return await this.#axios.get<T>(path, {
        headers: normalizedHeaders,
      });
    } catch (error: any) {
      // Use the token helper for better error handling
      if (getTokenErrorInfo(error).code !== 'UNKNOWN_ERROR') {
        const errorInfo = getTokenErrorInfo(error);

        if (!options.quiet) {
          this.logger.error(colors.red(`API request failed: ${errorInfo.userFriendlyMessage}`));

          // Log detailed error information with suggestions
          logTokenError(this.logger, error, 'API Request');
        }

        // A known code comes from the response's status, so the error always has a response here.
        error.tokenErrorInfo = errorInfo;

        throw error;
      }

      // Re-throw other errors as-is
      throw error;
    }
  }
}
