import { ZelkovaError } from '../contracts/index.js';

/** The settings of the tools module that milestone 1 uses. */
export interface ToolSettings {
  /** The most bytes of the JSON text of a tool result. */
  maxResultBytes: number;
}

export type ToolSettingsInput = Partial<ToolSettings>;

export const TOOL_SETTING_DEFAULTS: ToolSettings = {
  maxResultBytes: 1024 * 1024,
};

/**
 * Fills the defaults and checks each value.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid.
 */
export function resolveToolSettings(input: ToolSettingsInput = {}): ToolSettings {
  const settings = { ...TOOL_SETTING_DEFAULTS, ...input };
  if (!Number.isSafeInteger(settings.maxResultBytes) || settings.maxResultBytes < 1) {
    throw new ZelkovaError('invalid_input', 'The setting tools.maxResultBytes must be a whole number of 1 or more.', {
      setting: 'tools.maxResultBytes',
    });
  }
  return settings;
}
