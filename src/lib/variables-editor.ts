import { createHash } from 'node:crypto';
import type { Application } from 'express';
import { DistService, TEMPLATE_VARIABLES_FILE_NAME } from './dist.service.js';
import { MiAPI } from './pp.middleware.js';
import { serveClientPage } from './client-page.js';
import { type ProtectedEnvironment, describeEnvironment, getEnvironmentConfirmation } from './protected-environment.js';
import { DEFAULT_ENV_NAME } from './pp-dev-config.js';
import { ENVIRONMENT_CHANGED_CODE, PROTECTED_ENVIRONMENT_CODE } from '../shared/mi-environments.js';
import { CHANGED_SINCE_LOAD_CODE } from '../shared/save-conflict.js';
import {
  buildPageVariablesExport,
  isTemplateVariableTagType,
  planPageVariablesImport,
  validateValueAgainstTag,
  PageVariableEntry,
  PageVariableValidationIssue,
  TemplateVariableTag,
  TemplateVariablesSchema,
} from './page-variables-diff.js';

export const VARIABLES_EDITOR_PATH = '/@pp-dev/variables-editor';

// Matches MI's own "Create/Edit Variable" form: letters, digits, underscore, whitespace, hyphen.
const NAME_FORMAT_REGEX = /^[A-Za-z0-9_\s-]+$/;
const MISSING_DEPS_ERROR = 'Dist service or MiAPI is not defined';

interface VariablesEditorDeps {
  distService?: DistService;
  miAPI: MiAPI;
  /** Set when the environment is `protected`: saving values to MI asks for a confirmation. */
  protectedEnvironment?: ProtectedEnvironment;
  /**
   * The MI environment the dev server works with (PP-4840 phase 4). The values are loaded with it, and
   * a save of values loaded in another one is refused: after a switch, a tab left open would replace
   * the new environment's values with the old one's.
   */
  environment?: ProtectedEnvironment;
}

interface VariablesEditorRouteState {
  deps: VariablesEditorDeps;
}

const routeStates = new WeakMap<Application, VariablesEditorRouteState>();

/** The schema file: its text, and the schema when it is a JSON object with a `tags` array. */
interface SchemaFile {
  raw: string;
  schema: TemplateVariablesSchema | null;
  /** Why {@link schema} is `null`. */
  parseError?: string;
}

/**
 * Reads the schema file, `null` when there is none. The one reading of it, so the editor and the
 * routes that check values against it agree on what counts as a schema.
 */
async function readSchemaFile(distService: DistService): Promise<SchemaFile | null> {
  const buffer = await distService.readPublicTemplateVariablesFile();

  if (!buffer) {
    return null;
  }

  const raw = buffer.toString('utf-8');
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { raw, schema: null, parseError: error instanceof Error ? error.message : 'Invalid JSON' };
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as { tags?: unknown }).tags)
  ) {
    return { raw, schema: null, parseError: 'The root value must be a JSON object with a "tags" array.' };
  }

  return { raw, schema: parsed as TemplateVariablesSchema };
}

const hash = (text: string) => createHash('sha1').update(text).digest('hex');

/** What the schema file holds, as a version a save is checked against: `"none"` with no file. */
function schemaVersion(file: SchemaFile | null): string {
  return file ? hash(file.raw) : 'none';
}

/** The MI values as a version a save is checked against: their names and values, in name order. */
function valuesVersion(live: readonly { name: string; value: string }[]): string {
  const entries = live.map((entry) => [String(entry.name), String(entry.value)]);

  return hash(JSON.stringify(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

/** The version a save says it was made on: checked only when it names one. */
function baseVersionOf(body: unknown): string | undefined {
  const base = (body as { baseVersion?: unknown } | undefined)?.baseVersion;

  return typeof base === 'string' ? base : undefined;
}

/**
 * `null` when the file is missing, unreadable, or not valid `{tags: [...]}`. A tag without a name
 * (a hand-edited file; a save of the schema refuses it) is left out: it has no value to show, and
 * the values tab showed it as "(unnamed)", whose every save failed with a 400.
 */
async function readSchema(distService: DistService | undefined): Promise<TemplateVariablesSchema | null> {
  const schema = distService ? ((await readSchemaFile(distService))?.schema ?? null) : null;

  return (
    schema && {
      ...schema,
      tags: schema.tags.filter(
        (tag) => typeof tag === 'object' && tag !== null && typeof tag.name === 'string' && tag.name !== '',
      ),
    }
  );
}

/**
 * The `{name, value}[]` a request body's `tags` must be, copied to just those two keys (MI stores
 * whatever else an entry carries); `null` when it isn't one.
 */
function readPageVariableEntries(body: unknown): PageVariableEntry[] | null {
  const tags = typeof body === 'object' && body !== null ? (body as { tags?: unknown }).tags : undefined;

  if (!Array.isArray(tags)) {
    return null;
  }

  const entries: PageVariableEntry[] = [];

  for (const entry of tags as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      return null;
    }

    const { name, value } = entry as { name?: unknown; value?: unknown };

    if (typeof name !== 'string' || !name || typeof value !== 'string') {
      return null;
    }

    entries.push({ name, value });
  }

  return entries;
}

export function registerVariablesEditorRoutes(app: Application, deps: VariablesEditorDeps, clientDir?: string): void {
  const existing = routeStates.get(app);

  if (existing) {
    existing.deps = deps;

    return;
  }

  const current: VariablesEditorRouteState = { deps };

  routeStates.set(app, current);

  // ── API: read the schema file ───────────────────────────────────────────────
  app.get('/@api/variables/schema', async (_req, res) => {
    const { distService } = current.deps;

    if (!distService) {
      res.status(503).json({ error: MISSING_DEPS_ERROR });

      return;
    }

    const file = await readSchemaFile(distService);

    res.json({
      ...(file ? { exists: true, ...file } : { exists: false, schema: null, raw: null }),
      version: schemaVersion(file),
    });
  });

  // ── API: write the schema file ──────────────────────────────────────────────
  app.put('/@api/variables/schema', async (req, res) => {
    const { distService } = current.deps;

    if (!distService) {
      res.status(503).json({ error: MISSING_DEPS_ERROR });

      return;
    }

    const raw: unknown = (req.body as { raw?: unknown } | undefined)?.raw;

    if (typeof raw !== 'string') {
      res.status(400).json({ error: 'Request body must be { raw: string }.' });

      return;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(raw);
    } catch {
      res.status(400).json({ error: 'Not valid JSON.' });

      return;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      res.status(400).json({ error: 'The root value must be a JSON object.' });

      return;
    }

    const tags = (parsed as { tags?: unknown }).tags;

    if (!Array.isArray(tags)) {
      res.status(400).json({ error: '"tags" must be an array.' });

      return;
    }

    const invalidIndex = tags.findIndex(
      (tag) =>
        typeof tag !== 'object' ||
        tag === null ||
        typeof (tag as { name?: unknown }).name !== 'string' ||
        !(tag as { name: string }).name,
    );

    if (invalidIndex !== -1) {
      res.status(400).json({ error: `tags[${invalidIndex}] is missing a non-empty "name".` });

      return;
    }

    const warnings: string[] = [];
    const seenNames = new Set<string>();

    for (const tag of tags as TemplateVariableTag[]) {
      if (seenNames.has(tag.name)) {
        warnings.push(`Duplicate variable name "${tag.name}".`);
      }

      seenNames.add(tag.name);

      if (tag.tag_type && !isTemplateVariableTagType(tag.tag_type)) {
        warnings.push(`"${tag.name}" has an unrecognized tag_type "${tag.tag_type}".`);
      }

      // A string is what the editor keeps of additional_options text that isn't JSON (`{bad`):
      // saved as is, MI's editor gets a string where it reads an object or a list.
      if (typeof tag.additional_options === 'string' && tag.additional_options.trim() !== '') {
        warnings.push(`"${tag.name}" has additional_options that are text, not JSON (an object or a list).`);
      }

      // MI's own "Create/Edit Variable" form blocks names outside this pattern; here it's a
      // warning, not a hard block, since this endpoint also has to accept legacy/imported data.
      if (!NAME_FORMAT_REGEX.test(tag.name)) {
        warnings.push(
          `"${tag.name}" contains a character MI's own editor doesn't allow (only letters, digits, underscore, hyphen, and whitespace).`,
        );
      }
    }

    // Changed since the editor loaded it (by hand, by another tab): saved, the change would be lost
    // without a word. The editor asks, and sends the save again made on the version named here.
    const baseVersion = baseVersionOf(req.body);

    if (baseVersion !== undefined) {
      const version = schemaVersion(await readSchemaFile(distService));

      if (version !== baseVersion) {
        res.status(409).json({
          code: CHANGED_SINCE_LOAD_CODE,
          error: `${TEMPLATE_VARIABLES_FILE_NAME} changed since the editor loaded it. Save over the change?`,
          version,
        });

        return;
      }
    }

    try {
      await distService.saveTemplateVariablesFile(Buffer.from(raw, 'utf-8'));
    } catch (error) {
      // EACCES, ENOSPC, a read-only checkout: say so as JSON, which the editor shows, rather than
      // letting Express answer with an HTML error page.
      res.status(500).json({
        error: `Failed to write ${TEMPLATE_VARIABLES_FILE_NAME}.`,
        details: error instanceof Error ? error.message : String(error),
      });

      return;
    }

    // What the file holds now, as read back: the next save is made on it.
    let version: string | undefined;

    try {
      version = schemaVersion(await readSchemaFile(distService));
    } catch {
      // The next save goes unchecked; the save itself stands.
    }

    res.json({ ok: true, warnings, ...(version !== undefined ? { version } : {}) });
  });

  // ── API: read live values (+ schema, + the combined "what to show" view) ───
  app.get('/@api/variables/values', async (_req, res) => {
    const { distService, miAPI, environment } = current.deps;

    try {
      const schema = await readSchema(distService);
      const live = await miAPI.getLivePageVariables();
      const combined = buildPageVariablesExport(schema, live);

      // What the local pages show, so the editor can offer to bring them up to date with MI. And the
      // environment they are of, which the editor sends back with a save.
      res.json({
        schema,
        live,
        combined,
        local: miAPI.localPageVariables ?? null,
        ...(environment ? { environment: getEnvironmentConfirmation(environment) } : {}),
        version: valuesVersion(live),
      });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to fetch live page variables.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ── API: write live values (full replacement, matches MI's own PUT) ────────
  app.put('/@api/variables/values', async (req, res) => {
    const { distService, miAPI } = current.deps;
    const tags = readPageVariableEntries(req.body);

    if (!tags) {
      res.status(400).json({ error: 'Request body must be { tags: {name, value}[] }.' });

      return;
    }

    // MI keeps one value per name: of two entries with one name, one would be lost without a word.
    const duplicate = tags.map((entry) => entry.name).find((name, index, names) => names.indexOf(name) !== index);

    if (duplicate !== undefined) {
      res.status(400).json({ error: `Variable "${duplicate}" is listed more than once.` });

      return;
    }

    // Values loaded in another environment than the one the server works with now (a switch from the
    // dev panel, a config change): saved, they would replace this one's values with the other's.
    const { environment } = current.deps;

    if (
      environment &&
      (req.body as { environment?: unknown }).environment !== getEnvironmentConfirmation(environment)
    ) {
      res.status(409).json({
        code: ENVIRONMENT_CHANGED_CODE,
        error: `The dev server now works with the MI environment ${describeEnvironment(environment)}, not the one these values were loaded from: reload the editor, then make the changes again.`,
      });

      return;
    }

    // A protected environment: the editor asks with this text and sends the save again, confirmed for
    // the environment the server works with now. One the tab confirmed before a restart into another
    // is asked again.
    const { protectedEnvironment } = current.deps;

    if (protectedEnvironment) {
      const confirmation = getEnvironmentConfirmation(protectedEnvironment);

      if ((req.body as { confirmEnvironment?: unknown }).confirmEnvironment !== confirmation) {
        res.status(409).json({
          code: PROTECTED_ENVIRONMENT_CODE,
          error: `Saving writes the values to ${describeEnvironment(protectedEnvironment)}. This environment is protected: save to it?`,
          environment: protectedEnvironment.name ?? DEFAULT_ENV_NAME,
          confirmation,
        });

        return;
      }
    }

    // Changed in MI since the editor loaded them: a save is a full replacement, which would put the
    // values back without a word. Asked after the environment checks, never for another environment.
    const baseVersion = baseVersionOf(req.body);

    if (baseVersion !== undefined) {
      let version: string;

      try {
        version = valuesVersion(await miAPI.getLivePageVariables());
      } catch (error) {
        res.status(502).json({
          error: 'Failed to check the live page variables before saving.',
          details: error instanceof Error ? error.message : String(error),
        });

        return;
      }

      if (version !== baseVersion) {
        res.status(409).json({
          code: CHANGED_SINCE_LOAD_CODE,
          error: 'The values changed in MI since the editor loaded them. Save over the change?',
          version,
        });

        return;
      }
    }

    try {
      const schema = await readSchema(distService);
      const schemaMap = new Map<string, TemplateVariableTag>((schema?.tags ?? []).map((tag) => [tag.name, tag]));
      const warnings: PageVariableValidationIssue[] = [];

      for (const entry of tags) {
        const tag = schemaMap.get(entry.name);

        if (tag) {
          warnings.push(...validateValueAgainstTag(tag, entry.value));
        }
      }

      await miAPI.applyPageVariables(tags);

      // The local pages show the saved values from their next load on. If MI can't be asked now,
      // the save still stands, and the editor offers to update them later.
      let localError: string | undefined;

      try {
        await miAPI.reloadPageVariables();
      } catch (error) {
        localError = error instanceof Error ? error.message : String(error);
      }

      // The values in MI now, as read back: the next save is made on them.
      let version: string | undefined;

      try {
        version = valuesVersion(await miAPI.getLivePageVariables());
      } catch {
        // The next save goes unchecked; the save itself stands.
      }

      res.json({
        ok: true,
        warnings,
        local: miAPI.localPageVariables ?? null,
        ...(localError ? { localError } : {}),
        ...(version !== undefined ? { version } : {}),
      });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to save live page variables.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ── API: bring the values the local pages show up to date with MI (changed in MI itself, or a
  // save whose update failed). Every user's tab shows them from its next load on. ──────────────
  app.post('/@api/variables/values/local', async (_req, res) => {
    const { miAPI } = current.deps;

    try {
      await miAPI.reloadPageVariables();

      res.json({ local: miAPI.localPageVariables ?? null });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to update the local values.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ── API: candidate pages to import values from — every other page, pages sharing the
  // current template flagged so the UI can list them first ──────────────────────────────
  app.get('/@api/variables/pages', async (_req, res) => {
    const { miAPI } = current.deps;

    try {
      const allPages = await miAPI.listPages();
      // By id when the config names the page: the internal name is only known once a v7 page load
      // ran, and without it the current page was listed as one to import from.
      const isCurrentPage = (page: { id: number; internal_name: string }) =>
        miAPI.pageId !== undefined ? page.id === miAPI.pageId : page.internal_name === miAPI.internalPageName;
      const currentPage = allPages.find(isCurrentPage) ?? null;

      const pages = allPages
        .filter((page) => !isCurrentPage(page))
        .map((page) => ({
          id: page.id,
          name: page.name,
          internal_name: page.internal_name,
          sameTemplate:
            !!currentPage &&
            (currentPage.template_id != null
              ? page.template_id === currentPage.template_id
              : !!currentPage.template && page.template === currentPage.template),
        }));

      res.json({ pages, currentPageName: currentPage?.name ?? null });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to fetch the page list.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ── API: plan an import of another page's live values into the current page's schema —
  // matched by name, then checked against the target variable's type ─────────────────────
  app.get('/@api/variables/import-plan/:pageId', async (req, res) => {
    const { distService, miAPI } = current.deps;
    const pageId = Number(req.params.pageId);

    if (!Number.isInteger(pageId) || pageId <= 0) {
      res.status(400).json({ error: 'pageId must be a positive integer.' });

      return;
    }

    try {
      const schema = await readSchema(distService);
      const sourceValues = await miAPI.getPageVariablesFor(pageId);

      res.json(planPageVariablesImport(schema, sourceValues));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to fetch values from the selected page.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ── Web UI ───────────────────────────────────────────────────────────────────
  // The page, built from src/client/variables-editor into dist/client, and its script and styles.
  serveClientPage(app, {
    path: VARIABLES_EDITOR_PATH,
    name: 'variables-editor',
    clientDir,
    values: () => ({ templateLess: String(Boolean(current.deps.miAPI.isTemplateLess)) }),
  });
}
