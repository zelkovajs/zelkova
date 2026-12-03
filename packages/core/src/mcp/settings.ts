import { ZelkovaError, parseDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

/** The `mcp.*` settings of SPECS.md, section "Entry points", part "6. Configuration". */
export interface McpSettingsInput {
  /** `mcp.quickRunWait`: how long `tools/call` waits for a run before it returns a task. */
  quickRunWait?: Duration;
  /** `mcp.toolsListTtl`: how long a client may keep the result of `tools/list`. */
  toolsListTtl?: Duration;
}

/** The settings after `resolveMcpSettings` parsed them. */
export interface McpSettings {
  quickRunWaitMs: number;
  toolsListTtlMs: number;
}

export const MCP_SETTING_DEFAULTS = {
  quickRunWait: '10s',
  toolsListTtl: '60s',
} as const satisfies Required<McpSettingsInput>;

/**
 * Applies the defaults and parses the values. A value of `0s` is valid: `tools/call`
 * then returns a task at once, and a client keeps no list of tools.
 * @throws {ZelkovaError} `invalid_input` if a value is not a duration. Startup then stops.
 */
export function resolveMcpSettings(input: McpSettingsInput = {}): McpSettings {
  return {
    quickRunWaitMs: duration('mcp.quickRunWait', input.quickRunWait ?? MCP_SETTING_DEFAULTS.quickRunWait),
    toolsListTtlMs: duration('mcp.toolsListTtl', input.toolsListTtl ?? MCP_SETTING_DEFAULTS.toolsListTtl),
  };
}

function duration(setting: string, value: string): number {
  try {
    return parseDuration(value);
  } catch (error) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} is not valid: ${(error as Error).message}`, { setting });
  }
}
