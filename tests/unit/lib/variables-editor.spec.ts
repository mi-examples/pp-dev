import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { registerVariablesEditorRoutes, VARIABLES_EDITOR_PATH } from '../../../src/lib/variables-editor.js';
import type { DistService } from '../../../src/lib/dist.service.js';
import type { MiAPI } from '../../../src/lib/pp.middleware.js';

function makeApp() {
  const handlers = new Map<string, (req: any, res: any, next?: () => void) => any>();

  const app = {
    handlers,
    get(path: string, handler: (req: any, res: any) => any) {
      handlers.set(`GET ${path}`, handler);
    },
    put(path: string, handler: (req: any, res: any) => any) {
      handlers.set(`PUT ${path}`, handler);
    },
    post(path: string, handler: (req: any, res: any) => any) {
      handlers.set(`POST ${path}`, handler);
    },
  };

  return app as unknown as import('express').Application & { handlers: typeof handlers };
}

function makeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, string>,
    status(code: number) {
      res.statusCode = code;

      return res;
    },
    json(payload: unknown) {
      res.body = payload;

      return res;
    },
    setHeader(name: string, value: string) {
      res.headers[name] = value;
    },
    end(payload?: unknown) {
      res.body = payload;
    },
  };

  return res;
}

function register(deps: Parameters<typeof registerVariablesEditorRoutes>[1]) {
  const app = makeApp();

  registerVariablesEditorRoutes(app, deps);

  return app;
}

describe('registerVariablesEditorRoutes', () => {
  it('registers routes on every app instance', () => {
    const firstApp = register({ miAPI: {} as unknown as MiAPI });
    const secondApp = register({ miAPI: {} as unknown as MiAPI });

    expect(firstApp.handlers.size).toBeGreaterThan(0);
    expect(secondApp.handlers.size).toBe(firstApp.handlers.size);
  });

  it('keeps dependencies isolated between app instances', async () => {
    const firstApp = register({
      distService: {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from('{"tags":[{"name":"first"}]}')),
      } as unknown as DistService,
      miAPI: {} as unknown as MiAPI,
    });
    const secondApp = register({
      distService: {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from('{"tags":[{"name":"second"}]}')),
      } as unknown as DistService,
      miAPI: {} as unknown as MiAPI,
    });
    const firstRes = makeRes();
    const secondRes = makeRes();

    await firstApp.handlers.get('GET /@api/variables/schema')!({}, firstRes);
    await secondApp.handlers.get('GET /@api/variables/schema')!({}, secondRes);

    expect(firstRes.body.schema.tags[0].name).toBe('first');
    expect(secondRes.body.schema.tags[0].name).toBe('second');
  });

  it('updates dependencies when the same app is registered again', async () => {
    const app = makeApp();
    const firstDistService = {
      readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from('{"tags":[{"name":"first"}]}')),
    } as unknown as DistService;
    const secondDistService = {
      readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from('{"tags":[{"name":"second"}]}')),
    } as unknown as DistService;
    const res = makeRes();

    registerVariablesEditorRoutes(app, { distService: firstDistService, miAPI: {} as unknown as MiAPI });
    registerVariablesEditorRoutes(app, { distService: secondDistService, miAPI: {} as unknown as MiAPI });
    await app.handlers.get('GET /@api/variables/schema')!({}, res);

    expect(res.body.schema.tags[0].name).toBe('second');
  });

  describe('GET /@api/variables/schema', () => {
    it('errors when distService is not defined', async () => {
      const app = register({ miAPI: {} as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/schema')!({}, res);

      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ error: 'Dist service or MiAPI is not defined' });
    });

    it('reports exists:false when the file is missing', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const app = register({ distService, miAPI: {} as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/schema')!({}, res);

      expect(res.body).toEqual({ exists: false, schema: null, raw: null, version: 'none' });
    });

    it('returns the parsed schema plus raw text for a valid file', async () => {
      const raw = JSON.stringify({ tags: [{ name: 'foo' }] });
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from(raw)),
      } as unknown as DistService;
      const app = register({ distService, miAPI: {} as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/schema')!({}, res);

      expect(res.body).toEqual({ exists: true, schema: { tags: [{ name: 'foo' }] }, raw, version: expect.any(String) });
    });

    it('reports a parseError for a corrupt file, still returning raw text', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from('not json')),
      } as unknown as DistService;
      const app = register({ distService, miAPI: {} as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/schema')!({}, res);

      expect(res.body.exists).toBe(true);
      expect(res.body.schema).toBeNull();
      expect(res.body.raw).toBe('not json');
      expect(res.body.parseError).toBeTruthy();
    });

    // The editor used to get any JSON as the schema (`{}` showed an empty table whose save dropped
    // the rest of the file), while the values routes ignored it: both now read it one way.
    it.each([['{}'], ['[]'], ['{"tags":"x"}']])('reports %s as not a schema, still returning raw text', async (raw) => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from(raw)),
      } as unknown as DistService;
      const app = register({ distService, miAPI: {} as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/schema')!({}, res);

      expect(res.body).toEqual({
        exists: true,
        schema: null,
        raw,
        parseError: 'The root value must be a JSON object with a "tags" array.',
        version: expect.any(String),
      });
    });
  });

  describe('PUT /@api/variables/schema', () => {
    function setup() {
      const saveTemplateVariablesFile = vi.fn().mockResolvedValue('public/__template_variables.json');
      const distService = {
        readPublicTemplateVariablesFile: vi.fn(),
        saveTemplateVariablesFile,
      } as unknown as DistService;
      const app = register({ distService, miAPI: {} as unknown as MiAPI });

      return { app, saveTemplateVariablesFile };
    }

    it('400s on malformed JSON', async () => {
      const { app } = setup();
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/schema')!({ body: { raw: 'not json' } }, res);

      expect(res.statusCode).toBe(400);
    });

    it('400s when tags is not an array', async () => {
      const { app } = setup();
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/schema')!({ body: { raw: JSON.stringify({ tags: 'nope' }) } }, res);

      expect(res.statusCode).toBe(400);
    });

    it('400s when a tag is missing a non-empty name', async () => {
      const { app } = setup();
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/schema')!(
        { body: { raw: JSON.stringify({ tags: [{ name: '' }] }) } },
        res,
      );

      expect(res.statusCode).toBe(400);
    });

    it('saves and returns warnings for duplicate names / unknown tag_type, without blocking', async () => {
      const { app, saveTemplateVariablesFile } = setup();
      const raw = JSON.stringify({
        tags: [
          { name: 'dup', tag_type: 'text' },
          { name: 'dup', tag_type: 'not-a-real-type' },
        ],
      });

      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/schema')!({ body: { raw } }, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.warnings.length).toBeGreaterThanOrEqual(2);
      expect(saveTemplateVariablesFile).toHaveBeenCalledWith(Buffer.from(raw, 'utf-8'));
    });

    it("warns (without blocking) on a name MI's own editor would reject, but accepts a valid one", async () => {
      const { app } = setup();
      const raw = JSON.stringify({
        tags: [{ name: 'has a valid_name-here' }, { name: 'has$special!chars' }],
      });

      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/schema')!({ body: { raw } }, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.warnings).toEqual([expect.stringContaining('"has$special!chars" contains a character')]);
    });

    // What the editor keeps of additional_options text that isn't JSON is that text, as a string:
    // saved without a word, MI's editor got a string where it reads an object or a list.
    it('warns (without blocking) on additional_options that are text, not JSON', async () => {
      const { app } = setup();
      const raw = JSON.stringify({
        tags: [
          { name: 'bad', additional_options: '{bad' },
          { name: 'empty', additional_options: '' },
          { name: 'list', additional_options: [{ name: 'id' }] },
        ],
      });

      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/schema')!({ body: { raw } }, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.warnings).toEqual([expect.stringContaining('"bad" has additional_options that are text')]);
    });

    // A change made to the file since the editor loaded it (by hand, by another tab) was lost.
    describe('changed since the editor loaded it', () => {
      const loaded = JSON.stringify({ tags: [{ name: 'a' }] });
      const changed = JSON.stringify({ tags: [{ name: 'a' }, { name: 'added by hand' }] });
      const saved = JSON.stringify({ tags: [{ name: 'b' }] });

      async function versionOf(raw: string) {
        const app = register({
          distService: {
            readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from(raw)),
          } as unknown as DistService,
          miAPI: {} as unknown as MiAPI,
        });
        const res = makeRes();

        await app.handlers.get('GET /@api/variables/schema')!({}, res);

        return res.body.version as string;
      }

      function setupWithFile(onDisk: string) {
        let file = onDisk;
        const saveTemplateVariablesFile = vi.fn(async (buffer: Buffer) => {
          file = buffer.toString('utf-8');
        });
        const distService = {
          readPublicTemplateVariablesFile: vi.fn(async () => Buffer.from(file)),
          saveTemplateVariablesFile,
        } as unknown as DistService;
        const app = register({ distService, miAPI: {} as unknown as MiAPI });
        const save = async (body: unknown) => {
          const res = makeRes();

          await app.handlers.get('PUT /@api/variables/schema')!({ body }, res);

          return res;
        };

        return { save, saveTemplateVariablesFile };
      }

      it('asks with a 409 that names the version on disk, without saving', async () => {
        const { save, saveTemplateVariablesFile } = setupWithFile(changed);
        const res = await save({ raw: saved, baseVersion: await versionOf(loaded) });

        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({
          code: 'CHANGED_SINCE_LOAD',
          error: '__template_variables.json changed since the editor loaded it. Save over the change?',
          version: await versionOf(changed),
        });
        expect(saveTemplateVariablesFile).not.toHaveBeenCalled();
      });

      it('saves on the version on disk, and answers with the version it wrote', async () => {
        const { save, saveTemplateVariablesFile } = setupWithFile(changed);
        const res = await save({ raw: saved, baseVersion: await versionOf(changed) });

        expect(res.statusCode).toBe(200);
        expect(saveTemplateVariablesFile).toHaveBeenCalledTimes(1);
        expect(res.body.version).toBe(await versionOf(saved));
      });

      // Read back, the version was that of a change made right after the write (another tab, by
      // hand), and the editor's next save, made on what it wrote, went over that change unasked.
      it('answers with the version of what it wrote, not of a change made right after', async () => {
        const { save, saveTemplateVariablesFile } = setupWithFile(loaded);
        const written = saveTemplateVariablesFile.getMockImplementation()!;

        saveTemplateVariablesFile.mockImplementation(async (buffer: Buffer) => {
          await written(buffer);
          // Someone else's save lands before this one reads the file back.
          await written(Buffer.from(changed));
        });

        const res = await save({ raw: saved, baseVersion: await versionOf(loaded) });

        expect(res.statusCode).toBe(200);
        expect(res.body.version).toBe(await versionOf(saved));
      });

      it('takes a missing file as a version of its own', async () => {
        const { save } = setupWithFile(changed);

        expect((await save({ raw: saved, baseVersion: 'none' })).statusCode).toBe(409);
      });
    });

    it('answers with JSON when the file cannot be written', async () => {
      const { app, saveTemplateVariablesFile } = setup();
      const res = makeRes();

      saveTemplateVariablesFile.mockRejectedValue(new Error("EACCES: permission denied, open 'public/x'"));

      await app.handlers.get('PUT /@api/variables/schema')!({ body: { raw: '{"tags":[]}' } }, res);

      expect(res.statusCode).toBe(500);
      expect(res.body).toEqual({
        error: 'Failed to write __template_variables.json.',
        details: "EACCES: permission denied, open 'public/x'",
      });
    });
  });

  describe('GET /@api/variables/values', () => {
    it('combines schema defaults with live values via buildPageVariablesExport', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi
          .fn()
          .mockResolvedValue(Buffer.from(JSON.stringify({ tags: [{ name: 'greeting', default_value: 'hello' }] }))),
      } as unknown as DistService;
      const miAPI = {
        getLivePageVariables: vi.fn().mockResolvedValue([{ name: 'title', value: 'Live Title' }]),
      } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/values')!({}, res);

      expect(res.body.live).toEqual([{ name: 'title', value: 'Live Title' }]);
      expect(res.body.combined).toEqual(
        expect.arrayContaining([
          { name: 'greeting', value: 'hello' },
          { name: 'title', value: 'Live Title' },
        ]),
      );
    });

    it('leaves out a schema tag without a name, which no value can be saved for', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi
          .fn()
          .mockResolvedValue(Buffer.from(JSON.stringify({ tags: [{ default_value: 'x' }, { name: 'named' }] }))),
      } as unknown as DistService;
      const miAPI = { getLivePageVariables: vi.fn().mockResolvedValue([]) } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/values')!({}, res);

      expect(res.body.schema).toEqual({ tags: [{ name: 'named' }] });
      expect(res.body.combined).toEqual([{ name: 'named', value: '' }]);
    });

    it('sends what the local pages show along, to compare with MI', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const miAPI = {
        getLivePageVariables: vi.fn().mockResolvedValue([{ name: 'Region', value: 'EMEA' }]),
        localPageVariables: [{ name: 'Region', value: 'US' }],
      } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/values')!({}, res);

      expect(res.body.local).toEqual([{ name: 'Region', value: 'US' }]);
    });

    it('502s when fetching live variables fails', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const miAPI = {
        getLivePageVariables: vi.fn().mockRejectedValue(new Error('boom')),
      } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/values')!({}, res);

      expect(res.statusCode).toBe(502);
    });
  });

  describe('PUT /@api/variables/values', () => {
    // PP-4840 phase 4: after a switch from the dev panel, an editor tab left open still holds the old
    // environment's values; saved, they would replace the new one's.
    describe('values loaded in another MI environment', () => {
      const tags = [{ name: 'a', value: '1' }];
      const staging = { name: 'staging', url: 'https://mi.staging.example.com/', appId: 42 };

      function setup() {
        const miAPI = {
          applyPageVariables: vi.fn().mockResolvedValue(undefined),
          reloadPageVariables: vi.fn().mockResolvedValue(null),
          getLivePageVariables: vi.fn().mockResolvedValue([]),
          localPageVariables: null,
        } as unknown as MiAPI;
        const distService = {
          readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(Buffer.from('{"tags":[]}')),
        } as unknown as DistService;
        const app = register({ miAPI, distService, environment: staging });
        const call = async (method: 'GET' | 'PUT', body?: unknown) => {
          const res = makeRes();

          await app.handlers.get(`${method} /@api/variables/values`)!({ body }, res);

          return res;
        };

        return { app, miAPI, distService, call };
      }

      it('loads the values with their environment, and saves them with it', async () => {
        const { miAPI, call } = setup();
        const loaded = await call('GET');

        expect(loaded.body.environment).toBe('staging https://mi.staging.example.com 42');
        expect((await call('PUT', { tags, environment: loaded.body.environment })).statusCode).toBe(200);
        expect(miAPI.applyPageVariables).toHaveBeenCalledWith(tags);
      });

      it('refuses them after a switch to another environment, without saving', async () => {
        const { app, miAPI, distService, call } = setup();
        const loaded = await call('GET');

        registerVariablesEditorRoutes(app, {
          miAPI,
          distService,
          environment: { name: 'stg70', url: 'https://stg70.example.com', appId: 7 },
        });

        const res = await call('PUT', { tags, environment: loaded.body.environment });

        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({
          code: 'ENVIRONMENT_CHANGED',
          error: expect.stringContaining('now works with the MI environment stg70 (https://stg70.example.com, app 7)'),
        });
        expect(miAPI.applyPageVariables).not.toHaveBeenCalled();
      });

      it('refuses a save that says nothing of its environment (a tab opened before this version)', async () => {
        const { miAPI, call } = setup();

        expect((await call('PUT', { tags })).statusCode).toBe(409);
        expect(miAPI.applyPageVariables).not.toHaveBeenCalled();
      });
    });

    // PP-4840 phase 2: a save to a protected environment is confirmed for the one the server works
    // with now.
    describe('in a protected MI environment', () => {
      const staging = { name: 'staging', url: 'https://mi.staging.example.com/', appId: 42 };
      const tags = [{ name: 'a', value: '1' }];

      function setup(protectedEnvironment = staging) {
        const miAPI = {
          applyPageVariables: vi.fn().mockResolvedValue(undefined),
          reloadPageVariables: vi.fn().mockResolvedValue(null),
          localPageVariables: null,
        } as unknown as MiAPI;
        const deps = { miAPI, protectedEnvironment };
        const app = register(deps);
        const save = async (body: unknown) => {
          const res = makeRes();

          await app.handlers.get('PUT /@api/variables/values')!({ body }, res);

          return res;
        };

        return { app, miAPI, save };
      }

      it('asks with a 409 that names the environment, without saving', async () => {
        const { miAPI, save } = setup();
        const res = await save({ tags });

        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({
          code: 'PROTECTED_ENVIRONMENT',
          error:
            'Saving writes the values to staging (https://mi.staging.example.com, app 42). This environment is protected: save to it?',
          environment: 'staging',
          confirmation: 'staging https://mi.staging.example.com 42',
        });
        expect(miAPI.applyPageVariables).not.toHaveBeenCalled();
      });

      it('saves once confirmed for that environment', async () => {
        const { miAPI, save } = setup();
        const { confirmation } = (await save({ tags })).body;
        const res = await save({ tags, confirmEnvironment: confirmation });

        expect(res.statusCode).toBe(200);
        expect(miAPI.applyPageVariables).toHaveBeenCalledWith(tags);
      });

      it('asks again after a restart into another environment, whatever the tab confirmed', async () => {
        const { app, miAPI, save } = setup();
        const { confirmation } = (await save({ tags })).body;

        // The same routes, given the new server's dependencies (an in-process restart): the same
        // name on another MI instance.
        registerVariablesEditorRoutes(app, {
          miAPI,
          protectedEnvironment: { name: 'staging', url: 'https://mi.prod.example.com', appId: 42 },
        });

        const res = await save({ tags, confirmEnvironment: confirmation });

        expect(res.statusCode).toBe(409);
        expect(res.body.error).toContain('staging (https://mi.prod.example.com, app 42)');
        expect(miAPI.applyPageVariables).not.toHaveBeenCalled();
      });

      it('saves without asking once the environment is no longer protected', async () => {
        const { app, miAPI, save } = setup();

        registerVariablesEditorRoutes(app, { miAPI });

        expect((await save({ tags })).statusCode).toBe(200);
        expect(miAPI.applyPageVariables).toHaveBeenCalledWith(tags);
      });

      it('checks the body before asking', async () => {
        const { save } = setup();

        expect((await save({ tags: [{ name: 'x' }] })).statusCode).toBe(400);
      });
    });

    // A save is a full replacement: values changed in MI since the editor loaded them were put back.
    describe('changed in MI since the editor loaded them', () => {
      const loadedLive = [
        { name: 'a', value: '1' },
        { name: 'b', value: '2' },
      ];

      function setupWithLive(live: { name: string; value: string }[], deps: object = {}) {
        let current = live;
        const miAPI = {
          applyPageVariables: vi.fn(async (tags: { name: string; value: string }[]) => {
            current = tags;
          }),
          reloadPageVariables: vi.fn().mockResolvedValue(null),
          getLivePageVariables: vi.fn(async () => current),
          localPageVariables: null,
        } as unknown as MiAPI;
        const distService = {
          readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
        } as unknown as DistService;
        const app = register({ distService, miAPI, ...deps });
        const call = async (method: 'GET' | 'PUT', body?: unknown) => {
          const res = makeRes();

          await app.handlers.get(`${method} /@api/variables/values`)!({ body }, res);

          return res;
        };

        return { miAPI, call };
      }

      it('asks with a 409 that names the version in MI, without saving', async () => {
        const before = setupWithLive(loadedLive);
        const baseVersion = (await before.call('GET')).body.version as string;
        const { miAPI, call } = setupWithLive([{ name: 'a', value: 'changed in MI' }, loadedLive[1]!]);
        const res = await call('PUT', { tags: [{ name: 'a', value: 'mine' }], baseVersion });

        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({
          code: 'CHANGED_SINCE_LOAD',
          error: 'The values changed in MI since the editor loaded them. Save over the change?',
          version: (await call('GET')).body.version,
        });
        expect(miAPI.applyPageVariables).not.toHaveBeenCalled();
      });

      it('takes the same values in another order as the same version', async () => {
        const before = setupWithLive(loadedLive);
        const baseVersion = (await before.call('GET')).body.version as string;
        const { call } = setupWithLive([...loadedLive].reverse());

        expect((await call('PUT', { tags: [{ name: 'a', value: 'mine' }], baseVersion })).statusCode).toBe(200);
      });

      it('answers a save with the version of the values in MI after it', async () => {
        const { call } = setupWithLive(loadedLive);
        const baseVersion = (await call('GET')).body.version as string;
        const res = await call('PUT', { tags: [{ name: 'a', value: 'mine' }], baseVersion });

        expect(res.statusCode).toBe(200);
        expect(res.body.version).toBe((await call('GET')).body.version);
        expect(res.body.version).not.toBe(baseVersion);
      });

      it('asks only once the environment checks pass', async () => {
        const staging = { name: 'staging', url: 'https://mi.staging.example.com/', appId: 42 };
        const { call } = setupWithLive(loadedLive, { protectedEnvironment: staging });
        const tags = [{ name: 'a', value: 'mine' }];
        const asked = await call('PUT', { tags, baseVersion: 'stale' });

        expect(asked.body.code).toBe('PROTECTED_ENVIRONMENT');

        const confirmed = await call('PUT', {
          tags,
          baseVersion: 'stale',
          confirmEnvironment: asked.body.confirmation,
        });

        expect(confirmed.body.code).toBe('CHANGED_SINCE_LOAD');

        const overwritten = await call('PUT', {
          tags,
          baseVersion: confirmed.body.version,
          confirmEnvironment: asked.body.confirmation,
        });

        expect(overwritten.statusCode).toBe(200);
      });
    });

    it('400s on a malformed body', async () => {
      const app = register({ miAPI: { applyPageVariables: vi.fn() } as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!({ body: { tags: [{ name: 'x' }] } }, res);

      expect(res.statusCode).toBe(400);
    });

    it.each([
      [undefined],
      [null],
      ['tags'],
      [{ tags: 'x' }],
      [{ tags: [null] }],
      [{ tags: [{ name: '', value: '' }] }],
    ])('400s on the body %j', async (body) => {
      const applyPageVariables = vi.fn();
      const app = register({ miAPI: { applyPageVariables } as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!({ body }, res);

      expect(res.statusCode).toBe(400);
      expect(applyPageVariables).not.toHaveBeenCalled();
    });

    // MI keeps one value per name: the replacement went through, and one of the two was gone.
    it('400s on a name listed twice, without saving', async () => {
      const applyPageVariables = vi.fn();
      const app = register({ miAPI: { applyPageVariables } as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!(
        {
          body: {
            tags: [
              { name: 'a', value: '1' },
              { name: 'b', value: '2' },
              { name: 'a', value: '3' },
            ],
          },
        },
        res,
      );

      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: 'Variable "a" is listed more than once.' });
      expect(applyPageVariables).not.toHaveBeenCalled();
    });

    // Anything else an entry carried went to MI, which stores it.
    it('sends MI only the name and value of each entry', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const applyPageVariables = vi.fn().mockResolvedValue(undefined);
      const miAPI = { applyPageVariables, reloadPageVariables: vi.fn().mockResolvedValue([]) } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!(
        { body: { tags: [{ name: 'Region', value: 'US', uid: 'x', __proto__: { injected: true }, extra: 1 }] } },
        res,
      );

      expect(res.statusCode).toBe(200);
      expect(applyPageVariables).toHaveBeenCalledWith([{ name: 'Region', value: 'US' }]);
      expect(Object.keys(applyPageVariables.mock.calls[0][0][0])).toEqual(['name', 'value']);
    });

    it('saves and returns non-blocking warnings from validateValueAgainstTag', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi
          .fn()
          .mockResolvedValue(Buffer.from(JSON.stringify({ tags: [{ name: 'flag', tag_type: 'boolean' }] }))),
      } as unknown as DistService;
      const applyPageVariables = vi.fn().mockResolvedValue(undefined);
      const app = register({ distService, miAPI: { applyPageVariables } as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!(
        { body: { tags: [{ name: 'flag', value: 'not-a-bool' }] } },
        res,
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.warnings).toContainEqual(expect.objectContaining({ name: 'flag', severity: 'warning' }));
      expect(applyPageVariables).toHaveBeenCalledWith([{ name: 'flag', value: 'not-a-bool' }]);
    });

    it('updates what the local pages show after saving', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const miAPI = {
        applyPageVariables: vi.fn().mockResolvedValue(undefined),
        reloadPageVariables: vi.fn().mockResolvedValue([]),
        localPageVariables: [{ name: 'x', value: 'y' }],
      } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!({ body: { tags: [{ name: 'x', value: 'y' }] } }, res);

      expect(miAPI.reloadPageVariables).toHaveBeenCalledOnce();
      expect(res.body).toMatchObject({ ok: true, local: [{ name: 'x', value: 'y' }] });
      expect(res.body.localError).toBeUndefined();
    });

    it('still saves when the local pages cannot be updated, and says so', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const miAPI = {
        applyPageVariables: vi.fn().mockResolvedValue(undefined),
        reloadPageVariables: vi.fn().mockRejectedValue(new Error('timeout')),
      } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!({ body: { tags: [{ name: 'x', value: 'y' }] } }, res);

      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ ok: true, localError: 'timeout' });
    });

    it('502s when applyPageVariables throws', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const miAPI = {
        applyPageVariables: vi.fn().mockRejectedValue(new Error('boom')),
      } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('PUT /@api/variables/values')!({ body: { tags: [{ name: 'x', value: 'y' }] } }, res);

      expect(res.statusCode).toBe(502);
    });
  });

  describe('POST /@api/variables/values/local', () => {
    it('reloads the values the local pages show from MI', async () => {
      const miAPI = {
        reloadPageVariables: vi.fn().mockResolvedValue([]),
        localPageVariables: [{ name: 'Region', value: 'EMEA' }],
      } as unknown as MiAPI;
      const app = register({ miAPI });
      const res = makeRes();

      await app.handlers.get('POST /@api/variables/values/local')!({}, res);

      expect(miAPI.reloadPageVariables).toHaveBeenCalledOnce();
      expect(res.body).toEqual({ local: [{ name: 'Region', value: 'EMEA' }] });
    });

    it('502s when MI cannot be asked', async () => {
      const miAPI = { reloadPageVariables: vi.fn().mockRejectedValue(new Error('boom')) } as unknown as MiAPI;
      const app = register({ miAPI });
      const res = makeRes();

      await app.handlers.get('POST /@api/variables/values/local')!({}, res);

      expect(res.statusCode).toBe(502);
    });
  });

  describe('GET /@api/variables/pages', () => {
    function page(
      overrides: Partial<{
        id: number;
        name: string;
        internal_name: string;
        template_id: number | null;
        template: string | null;
      }>,
    ) {
      return {
        id: 1,
        name: 'Page',
        internal_name: 'page',
        enabled: 'Y',
        visible_in_homepage: 'Y',
        template_id: null,
        template: null,
        ...overrides,
      };
    }

    it('excludes the current page and flags pages sharing its template first', async () => {
      const miAPI = {
        internalPageName: 'sales-q3',
        listPages: vi
          .fn()
          .mockResolvedValue([
            page({ id: 1, name: 'Sales Dashboard (Q3)', internal_name: 'sales-q3', template_id: 313 }),
            page({ id: 2, name: 'Sales Dashboard (Q1)', internal_name: 'sales-q1', template_id: 313 }),
            page({ id: 3, name: 'Marketing Overview', internal_name: 'marketing', template_id: 99 }),
          ]),
      } as unknown as MiAPI;
      const app = register({ miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/pages')!({}, res);

      expect(res.body.currentPageName).toBe('Sales Dashboard (Q3)');
      expect(res.body.pages).toEqual([
        { id: 2, name: 'Sales Dashboard (Q1)', internal_name: 'sales-q1', sameTemplate: true },
        { id: 3, name: 'Marketing Overview', internal_name: 'marketing', sameTemplate: false },
      ]);
    });

    it('falls back to comparing template internal_name when template_id is absent', async () => {
      const miAPI = {
        internalPageName: 'current',
        listPages: vi
          .fn()
          .mockResolvedValue([
            page({ id: 1, internal_name: 'current', template_id: null, template: 'shared-template' }),
            page({ id: 2, internal_name: 'other', template_id: null, template: 'shared-template' }),
          ]),
      } as unknown as MiAPI;
      const app = register({ miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/pages')!({}, res);

      expect(res.body.pages).toEqual([{ id: 2, name: 'Page', internal_name: 'other', sameTemplate: true }]);
    });

    // The internal name is only known once a v7 page load ran: without it, the current page was
    // listed as a page to import values from.
    it('excludes the current page by its id when its internal name is not known', async () => {
      const miAPI = {
        pageId: 1,
        internalPageName: undefined,
        listPages: vi
          .fn()
          .mockResolvedValue([
            page({ id: 1, name: 'Current', internal_name: 'current', template_id: 313 }),
            page({ id: 2, name: 'Sibling', internal_name: 'sibling', template_id: 313 }),
          ]),
      } as unknown as MiAPI;
      const app = register({ miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/pages')!({}, res);

      expect(res.body.currentPageName).toBe('Current');
      expect(res.body.pages).toEqual([{ id: 2, name: 'Sibling', internal_name: 'sibling', sameTemplate: true }]);
    });

    it('502s when listPages throws', async () => {
      const miAPI = {
        internalPageName: 'current',
        listPages: vi.fn().mockRejectedValue(new Error('boom')),
      } as unknown as MiAPI;
      const app = register({ miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/pages')!({}, res);

      expect(res.statusCode).toBe(502);
    });
  });

  describe('GET /@api/variables/import-plan/:pageId', () => {
    it('400s on a non-numeric pageId', async () => {
      const app = register({ miAPI: {} as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/import-plan/:pageId')!({ params: { pageId: 'abc' } }, res);

      expect(res.statusCode).toBe(400);
    });

    it('plans an import against the current schema', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi
          .fn()
          .mockResolvedValue(Buffer.from(JSON.stringify({ tags: [{ name: 'title', tag_type: 'text' }] }))),
      } as unknown as DistService;
      const getPageVariablesFor = vi.fn().mockResolvedValue([
        { name: 'title', value: 'From other page' },
        { name: 'unknown_var', value: 'x' },
      ]);
      const app = register({ distService, miAPI: { getPageVariablesFor } as unknown as MiAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/import-plan/:pageId')!({ params: { pageId: '42' } }, res);

      expect(getPageVariablesFor).toHaveBeenCalledWith(42);
      expect(res.body.importable).toEqual([{ name: 'title', sourceValue: 'From other page', tagType: 'text' }]);
      expect(res.body.skipped).toEqual([
        { name: 'unknown_var', sourceValue: 'x', reason: "Not in the current page's schema." },
      ]);
    });

    it('502s when getPageVariablesFor throws', async () => {
      const distService = {
        readPublicTemplateVariablesFile: vi.fn().mockResolvedValue(null),
      } as unknown as DistService;
      const miAPI = {
        getPageVariablesFor: vi.fn().mockRejectedValue(new Error('boom')),
      } as unknown as MiAPI;
      const app = register({ distService, miAPI });
      const res = makeRes();

      await app.handlers.get('GET /@api/variables/import-plan/:pageId')!({ params: { pageId: '1' } }, res);

      expect(res.statusCode).toBe(502);
    });
  });

  // The page was a template literal built on every request; it is now built from
  // src/client/variables-editor into dist/client, and served from there.
  describe(`GET ${VARIABLES_EDITOR_PATH}`, () => {
    let clientDir: string;

    beforeEach(() => {
      clientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-dev-editor-client-'));
      fs.copyFileSync(
        path.resolve(__dirname, '../../../src/client/variables-editor/variables-editor.html'),
        path.join(clientDir, 'variables-editor.html'),
      );
      fs.writeFileSync(path.join(clientDir, 'variables-editor.css'), 'body{}');
    });

    afterEach(() => {
      fs.rmSync(clientDir, { recursive: true, force: true });
    });

    const servePage = (isTemplateLess: boolean) => {
      const app = makeApp();
      const res = makeRes();

      registerVariablesEditorRoutes(app, { miAPI: { isTemplateLess } as unknown as MiAPI }, clientDir);

      return new Promise<typeof res>((resolve) => {
        res.end = (payload?: unknown) => {
          res.body = payload;
          resolve(res);
        };
        app.handlers.get(`GET ${VARIABLES_EDITOR_PATH}`)!({}, res);
      });
    };

    it('serves the built page, saying whether it has a template', async () => {
      const page = await servePage(false);

      expect(page.headers['Content-Type']).toBe('text/html; charset=utf-8');
      expect(page.body).toContain('<body data-template-less="false">');
      expect(page.body).toContain('<script type="module" src="/@pp-dev/variables-editor/variables-editor.js">');
      expect((await servePage(true)).body).toContain('<body data-template-less="true">');
    });

    it("serves the page's styles and nothing else from the folder", async () => {
      const app = makeApp();

      registerVariablesEditorRoutes(app, { miAPI: {} as unknown as MiAPI }, clientDir);

      const get = (file: string) =>
        new Promise<string | 'next'>((resolve) => {
          const res = makeRes();

          res.end = (payload?: unknown) => resolve(String(payload));
          app.handlers.get(`GET ${VARIABLES_EDITOR_PATH}/:file`)!({ params: { file } }, res, () => resolve('next'));
        });

      expect(await get('variables-editor.css')).toBe('body{}');
      expect(await get('variables-editor.html')).toBe('next');
      expect(await get('../package.json')).toBe('next');
    });

    it('no longer has the new-uid route: the page makes uids with the browser crypto', () => {
      expect(register({ miAPI: {} as unknown as MiAPI }).handlers.has('GET /@api/variables/new-uid')).toBe(false);
    });
  });
});
