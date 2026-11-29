import { z } from 'zod';

import { variableOf } from './config.js';
import { CONFIG_SCHEMA, DURATION_PATTERN, moduleDefaults } from './config-schema.js';

/** One setting of `zelkova.config.ts`, as the configuration reference of the website shows it. */
export interface SettingReference {
  /** The dotted path, such as `runtime.maxRunning`. */
  path: string;
  /** The `ZELKOVA__` variable that sets the value. */
  variable: string;
  /** The type in words, such as `duration` or `list of strings`. */
  type: string;
  /** The default value, or `undefined` if the setting has no default. */
  default: unknown;
  /** True if the configuration must give a value, because the setting has no default. */
  required: boolean;
  /** The description from `CONFIG_SCHEMA`, or `undefined` if the schema gives none. */
  description: string | undefined;
}

/** The part of a JSON Schema that this file reads. */
interface JsonSchema {
  type?: string;
  pattern?: string;
  format?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
}

/**
 * Each setting of `CONFIG_SCHEMA`, in the order of the schema. The function reads the
 * schema and the module defaults, so a new setting needs no change here. The free
 * keys under `app` belong to the application, so the list does not hold them.
 */
export function settingReference(): SettingReference[] {
  const json = z.toJSONSchema(CONFIG_SCHEMA, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  const defaults = moduleDefaults();
  const settings: SettingReference[] = [];
  const visit = (node: JsonSchema, path: string[]): void => {
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      const childPath = [...path, key];
      if (child.properties !== undefined) {
        visit(child, childPath);
        continue;
      }
      const dotted = childPath.join('.');
      const value = valueAt(defaults, childPath);
      settings.push({
        path: dotted,
        variable: variableOf(dotted),
        type: typeText(child),
        default: value,
        required: value === undefined && (node.required ?? []).includes(key),
        description: child.description,
      });
    }
  };
  visit(json, []);
  return settings;
}

function typeText(node: JsonSchema): string {
  if (node.anyOf !== undefined) return node.anyOf.map(typeText).join(' or ');
  switch (node.type) {
    case 'string':
      if (node.pattern === DURATION_PATTERN.source) return 'duration';
      if (node.format === 'uri') return 'URL';
      return 'string';
    case 'array':
      return `list of ${node.items === undefined ? 'values' : `${typeText(node.items)}s`}`;
    case 'boolean':
      return 'boolean';
    case 'number':
      return 'number';
    default:
      return node.type ?? 'any value';
  }
}

function valueAt(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const part of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
