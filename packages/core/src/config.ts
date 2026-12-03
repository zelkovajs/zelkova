import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isSecretName, parseDuration } from './contracts/index.js';
import { resolveDataSettings } from './data/index.js';
import { resolveIdentitySettings } from './identity/index.js';
import { resolveLlmSettings } from './llm/index.js';
import { resolveLogSettings } from './logger/index.js';
import { resolveRuntimeSettings } from './runtime/index.js';
import { resolveConsoleSettings, resolveServerSettings } from './server/index.js';
import { resolveMcpSettings } from './mcp/index.js';
import { resolveStoreSettings } from './store/index.js';
import { resolveToolSettings } from './tools/index.js';

import { SETTING_KINDS, moduleDefaults, validateConfig } from './config-schema.js';
import type { LeafKind, ZelkovaConfig, ZelkovaConfigInput } from './config-schema.js';
import { StartupError } from './errors.js';
import { isPlainObject } from './setting.js';

/** The environment of the process, or a copy of it in a test. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** The default name of the configuration file, at the project root. */
export const CONFIG_FILE = 'zelkova.config.ts';

/** The prefix of an environment variable that sets a setting. */
export const ENV_PREFIX = 'ZELKOVA__';

/** Where the value of a setting came from. */
export type ConfigSource =
  | { kind: 'default' }
  | { kind: 'file'; file: string }
  | { kind: 'env'; variable: string };

/** The configuration in effect. It does not change for the life of the process. */
export interface Configuration {
  readonly values: ZelkovaConfig;
  /** The file that the configuration read, or `null` if no file exists. */
  readonly file: string | null;
  /** The value at a dotted path, such as `runtime.maxRunning`, or `undefined`. */
  get(path: string): unknown;
  /** Where the value at a dotted path came from, or `undefined` for a path that has no value. */
  source(path: string): ConfigSource | undefined;
}

/** Returns the configuration as it is. It gives a type to `zelkova.config.ts`. */
export function defineConfig<const C extends ZelkovaConfigInput>(config: C): C {
  return config;
}

export interface LoadConfigOptions {
  /** The project root. The default is the current directory. */
  cwd?: string;
  env?: Environment;
  /**
   * The values of a configuration file. With them, the function reads no file, and
   * `ZELKOVA_CONFIG` has no effect. The testing module gives them.
   */
  values?: Record<string, unknown>;
  /**
   * The `consoleRoot` option of `Zelkova.create`. If the option is given, startup checks
   * its directory in place of `console.root`. `null` serves no console and needs no files.
   */
  consoleRoot?: string | null;
}

/** The `file` of a `ConfigSource` for a value that `LoadConfigOptions.values` gave. */
export const GIVEN_VALUES = '(given values)';

/**
 * Startup step 1. It merges the module defaults, the configuration file and the
 * `ZELKOVA__` variables, in that order, and validates the result once.
 * @throws {StartupError} at step 1, with every problem that it found.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<Configuration> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const problems: string[] = [];
  const merged = moduleDefaults();
  const sources = new Map<string, ConfigSource>();
  for (const path of leafPaths(merged)) sources.set(path, { kind: 'default' });

  // Layer 2: the file, or the values that take its place.
  const named = env['ZELKOVA_CONFIG'];
  let file = resolve(cwd, named !== undefined && named !== '' ? named : CONFIG_FILE);
  let fileValues: Record<string, unknown> = {};
  let used: string | null = null;
  if (options.values !== undefined) {
    file = GIVEN_VALUES;
    if (!isPlainObject(options.values)) problems.push('The given configuration values are not an object.');
    else fileValues = structuredCloneSafe(options.values);
  } else if (existsSync(file)) {
    used = file;
    try {
      const loaded = (await import(pathToFileURL(file).href)) as { default?: unknown };
      const value = loaded.default ?? loaded;
      if (!isPlainObject(value)) problems.push(`The configuration file ${file} does not export an object.`);
      else fileValues = value;
    } catch (error) {
      problems.push(`The configuration file ${file} did not load: ${(error as Error).message}`);
    }
  } else if (named !== undefined && named !== '') {
    problems.push(`ZELKOVA_CONFIG names the file ${file}, which does not exist.`);
  }
  for (const path of leafPaths(fileValues)) sources.set(path, { kind: 'file', file });
  deepMerge(merged, fileValues);

  // Layer 3: the environment variables.
  for (const [variable, raw] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
    if (!variable.startsWith(ENV_PREFIX) || raw === undefined) continue;
    const path = envPath(variable, fileValues);
    if (path === null) {
      problems.push(`The environment variable ${variable} names no known setting. Check the name for a typo.`);
      continue;
    }
    const kind = SETTING_KINDS.get(path) ?? appKind(readPath(fileValues, path));
    const value = parseEnvValue(raw, kind);
    if (value === undefined) {
      problems.push(`The environment variable ${variable} must hold a ${kindName(kind)}.`);
      continue;
    }
    writePath(merged, path, value);
    sources.set(path, { kind: 'env', variable });
  }

  // The one validation of the merged result, and then the checks of each module.
  const validated = validateConfig(merged);
  if ('problems' in validated) problems.push(...validated.problems);
  problems.push(...secretProblems(merged, ''));
  if (problems.length > 0) throw new StartupError(1, problems);
  const config = (validated as { config: ZelkovaConfig }).config;
  problems.push(...moduleProblems(config), ...consoleRootProblems(config, cwd, options.consoleRoot));
  if (problems.length > 0) throw new StartupError(1, problems);

  return {
    values: config,
    file: used,
    get: (path) => readPath(config, path),
    source(path) {
      const exact = sources.get(path);
      if (exact !== undefined) return exact;
      // A path to an object: the source of its newest leaf.
      let found: ConfigSource | undefined;
      for (const [leaf, source] of sources) {
        if (!leaf.startsWith(`${path}.`)) continue;
        if (found === undefined || rank(source) > rank(found)) found = source;
      }
      return found;
    },
  };
}

function rank(source: ConfigSource): number {
  return source.kind === 'env' ? 2 : source.kind === 'file' ? 1 : 0;
}

/** Runs the settings check of each module, so that one run reports all of them. */
function moduleProblems(config: ZelkovaConfig): string[] {
  const problems: string[] = [];
  const check = (fn: () => unknown): void => {
    try {
      fn();
    } catch (error) {
      problems.push((error as Error).message);
    }
  };
  check(() => resolveStoreSettings(config.store));
  check(() => resolveLogSettings(config.logs));
  check(() => resolveIdentitySettings({ ...config.identity, publicUrl: config.server.publicUrl }));
  check(() => resolveRuntimeSettings({ ...config.runtime, ...config.router }));
  check(() => resolveLlmSettings(config.llm));
  check(() => resolveToolSettings(config.tools));
  check(() => resolveDataSettings(config.data));
  check(() => resolveServerSettings(config.server));
  check(() => resolveConsoleSettings(config.console));
  check(() => resolveMcpSettings(config.mcp));
  check(() => {
    try {
      parseDuration(config.app.shutdownTimeout);
    } catch (error) {
      throw new Error(`The setting app.shutdownTimeout is not valid: ${(error as Error).message}`, { cause: error });
    }
  });
  return problems;
}

/**
 * The web server sends `index.html` of the console for each page path. So a directory
 * in `console.root` without that file stops startup. A disabled console needs no files.
 * The option `consoleRoot` wins over both settings, so startup then checks its directory.
 */
function consoleRootProblems(config: ZelkovaConfig, cwd: string, option: string | null | undefined): string[] {
  if (option === null) return [];
  if (option !== undefined) {
    const dir = consoleRootDir(cwd, option);
    if (existsSync(join(dir, 'index.html'))) return [];
    return [`The option consoleRoot names the directory ${dir}, which holds no index.html.`];
  }
  const root = config.console.root;
  if (root === undefined || config.console.enabled === false) return [];
  const dir = consoleRootDir(cwd, root);
  if (existsSync(join(dir, 'index.html'))) return [];
  return [`The setting console.root names the directory ${dir}, which holds no index.html.`];
}

/** The absolute directory of `console.root`. A relative path starts at the project root. */
export function consoleRootDir(cwd: string, root: string): string {
  return resolve(cwd, root);
}

const SECRET_WORDS: ReadonlySet<string> = new Set(['password', 'secret', 'token', 'key']);

/**
 * Configuration never holds a secret. A key named `password`, `secret`, `token` or
 * `key`, alone or as the last word of a name such as `apiKey`, must hold a secret
 * name. The problem never holds the value.
 */
function secretProblems(value: unknown, path: string): string[] {
  if (!isPlainObject(value)) return [];
  const problems: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    const full = path === '' ? key : `${path}.${key}`;
    if (isPlainObject(item)) {
      problems.push(...secretProblems(item, full));
      continue;
    }
    const words = key.split(/(?=[A-Z])|[_-]/).filter((w) => w !== '');
    const last = words[words.length - 1]?.toLowerCase() ?? '';
    if (SECRET_WORDS.has(last) && !(typeof item === 'string' && isSecretName(item))) {
      problems.push(
        `The setting ${full} holds a value that is not a secret name. Configuration never holds a secret. ` +
          'Put the secret in the secret store, and give its name here.',
      );
    }
  }
  return problems;
}

/** Each dotted path to a value that is not a plain object. An array is one value. */
export function leafPaths(value: Record<string, unknown>, prefix = ''): string[] {
  const paths: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (isPlainObject(item)) paths.push(...leafPaths(item, path));
    else paths.push(path);
  }
  return paths;
}

/** Copies each value of `source` into `target`. A later plain object merges, and each other value replaces. */
function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, item] of Object.entries(source)) {
    const current = target[key];
    if (isPlainObject(item) && isPlainObject(current)) deepMerge(current, item);
    else target[key] = isPlainObject(item) ? structuredCloneSafe(item) : item;
  }
}

function structuredCloneSafe(value: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  deepMerge(copy, value);
  return copy;
}

function readPath(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const part of path.split('.')) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

function writePath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (isPlainObject(next)) current = next;
    else {
      const made: Record<string, unknown> = {};
      current[part] = made;
      current = made;
    }
  }
  current[parts[parts.length - 1]!] = value;
}

/** `maxRunning` becomes `MAX_RUNNING`. */
export function envName(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

/** The `ZELKOVA__` variable of a setting: `runtime.maxRunning` becomes `ZELKOVA__RUNTIME__MAX_RUNNING`. */
export function variableOf(path: string): string {
  return ENV_PREFIX + path.split('.').map(envName).join('__');
}

/** `MAX_RUNNING` becomes `maxRunning`. */
function camelName(segment: string): string {
  return segment.toLowerCase().replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/**
 * The dotted path of a `ZELKOVA__` variable, or `null` if it names no known setting.
 * Parts go between `__`: `ZELKOVA__RUNTIME__MAX_RUNNING` is `runtime.maxRunning`. Under
 * `app`, a key of the file keeps its spelling. Each other part becomes camelCase.
 */
function envPath(variable: string, fileValues: Record<string, unknown>): string | null {
  const segments = variable.slice(ENV_PREFIX.length).split('__');
  if (segments.some((s) => s === '')) return null;
  for (const path of SETTING_KINDS.keys()) {
    if (variableOf(path) === variable) return path;
  }
  if (segments[0] !== 'APP' || segments.length < 2) return null;
  const parts = ['app'];
  let node: unknown = fileValues['app'];
  for (const segment of segments.slice(1)) {
    const known = isPlainObject(node) ? Object.keys(node).find((key) => envName(key) === segment) : undefined;
    const part = known ?? camelName(segment);
    parts.push(part);
    node = isPlainObject(node) ? node[part] : undefined;
  }
  return parts.join('.');
}

/** The type of an `app.*` value: the type of the file's value, else a string. */
function appKind(fileValue: unknown): LeafKind {
  if (typeof fileValue === 'number') return 'number';
  if (typeof fileValue === 'boolean') return 'boolean';
  if (Array.isArray(fileValue)) return 'list';
  return 'string';
}

function kindName(kind: LeafKind): string {
  switch (kind) {
    case 'number':
      return 'number';
    case 'boolean':
      return 'true or false';
    case 'list':
      return 'list: a JSON array, or values with commas between them';
    case 'boolean-or-list':
      return 'true, false or a list';
    case 'object-list':
      return 'JSON array of objects';
    case 'string':
      return 'string';
  }
}

/** Parses the value of a `ZELKOVA__` variable by the type of its setting. Returns `undefined` for a bad value. */
function parseEnvValue(raw: string, kind: LeafKind): unknown {
  switch (kind) {
    case 'string':
      return raw;
    case 'number': {
      if (raw.trim() === '') return undefined;
      const value = Number(raw);
      return Number.isFinite(value) ? value : undefined;
    }
    case 'boolean':
      return raw === 'true' ? true : raw === 'false' ? false : undefined;
    case 'list':
      return parseList(raw);
    case 'boolean-or-list':
      return raw === 'true' ? true : raw === 'false' ? false : parseList(raw);
    case 'object-list':
      return parseObjectList(raw);
  }
}

/** A JSON array of objects, such as the links of `console.links`. The validation then checks each key. */
function parseObjectList(raw: string): Record<string, unknown>[] | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.every(isPlainObject) ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseList(raw: string): string[] | undefined {
  const text = raw.trim();
  if (text.startsWith('[')) {
    try {
      const value: unknown = JSON.parse(text);
      return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : undefined;
    } catch {
      return undefined;
    }
  }
  return text === '' ? [] : text.split(',').map((v) => v.trim());
}
