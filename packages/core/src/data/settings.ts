import { ZelkovaError } from '../contracts/index.js';

/** The settings of the data module, from SPECS.md, section "Tools, data contexts, and adapters", part "6. Configuration". */
export interface DataSettings {
  /** The largest file body that a file client puts, in bytes. */
  maxFileBytes: number;
  list: {
    /** The page size of a file `list` call that gives no `limit`. */
    defaultLimit: number;
    /** The largest page size of a file `list` call. A larger `limit` becomes this value. */
    maxLimit: number;
  };
}

export interface DataSettingsInput {
  maxFileBytes?: number;
  list?: Partial<DataSettings['list']>;
}

export const DATA_SETTING_DEFAULTS: DataSettings = {
  maxFileBytes: 100 * 1024 * 1024,
  list: { defaultLimit: 100, maxLimit: 1_000 },
};

/**
 * Fills the defaults and checks each value.
 * @throws {ZelkovaError} with the code `invalid_input` if a value is not valid.
 */
export function resolveDataSettings(input: DataSettingsInput = {}): DataSettings {
  const settings: DataSettings = {
    maxFileBytes: input.maxFileBytes ?? DATA_SETTING_DEFAULTS.maxFileBytes,
    list: { ...DATA_SETTING_DEFAULTS.list, ...input.list },
  };
  const whole = (setting: string, value: number): void => {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ZelkovaError('invalid_input', `The setting ${setting} must be a whole number of 1 or more.`, { setting });
    }
  };
  whole('data.maxFileBytes', settings.maxFileBytes);
  whole('data.list.defaultLimit', settings.list.defaultLimit);
  whole('data.list.maxLimit', settings.list.maxLimit);
  if (settings.list.defaultLimit > settings.list.maxLimit) {
    throw new ZelkovaError('invalid_input', 'The setting data.list.defaultLimit must not be larger than data.list.maxLimit.', {
      setting: 'data.list.defaultLimit',
    });
  }
  return settings;
}
