import { ZelkovaError } from '../contracts/index.js';

/** The settings of the tools module. */
export interface ToolSettings {
  /** The most bytes of the JSON text of a tool result. */
  maxResultBytes: number;
  /** The most characters of the input that the approval question of a model's tool call shows. */
  approvalInputPreview: number;
}

export type ToolSettingsInput = Partial<ToolSettings>;

export const TOOL_SETTING_DEFAULTS: ToolSettings = {
  maxResultBytes: 1024 * 1024,
  approvalInputPreview: 2_000,
};

/**
 * Fills the defaults and checks each value.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid.
 */
export function resolveToolSettings(input: ToolSettingsInput = {}): ToolSettings {
  const settings = { ...TOOL_SETTING_DEFAULTS, ...input };
  for (const key of ['maxResultBytes', 'approvalInputPreview'] as const) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] < 1) {
      throw new ZelkovaError('invalid_input', `The setting tools.${key} must be a whole number of 1 or more.`, {
        setting: `tools.${key}`,
      });
    }
  }
  return settings;
}
