import { ZelkovaError, isValidName, positiveDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

/** The settings of SPECS.md, section "Chat session manager", part "6. Configuration". */
export interface ChatSettingsInput {
  /** `chat.model`: a registered model name. The default is `llm.defaultModel`. */
  model?: string;
  /** `chat.maxTurns`: the model turns of a session without a valid proposal. */
  maxTurns?: number;
  /** `chat.maxMessages`: the messages that a session keeps. */
  maxMessages?: number;
  /** `chat.sessionTimeout`: a session with no message for this time expires. */
  sessionTimeout?: Duration;
  /** `chat.messageRate`: the messages of one account in one minute. */
  messageRate?: number;
  /** `chat.yesWords`: a text that is one of these words starts the proposed run. */
  yesWords?: readonly string[];
  /** `chat.noWords`: a text that is one of these words closes the session. */
  noWords?: readonly string[];
  /** `chat.maxResultChars`: the most characters of the result text in a `result` outbox item. */
  maxResultChars?: number;
  /** `chat.adapters`: the chat service adapters that run in the instance process (#832). */
  adapters?: readonly ChatAdapterEntry[];
}

/** One entry of `chat.adapters`. */
export interface ChatAdapterEntry {
  /** The name of the adapter registration. */
  registration: string;
  /** The npm package of the adapter. Its default export is a subclass of `ConversationalAdapter`. */
  package: string;
  /** The option of the adapter, and the name of the stored secret that gives its value. */
  secrets?: Readonly<Record<string, string>>;
}

/** The settings after `resolveChatSettings` parsed them. */
export interface ChatSettings {
  /** `null` means `llm.defaultModel`. */
  model: string | null;
  maxTurns: number;
  maxMessages: number;
  sessionTimeoutMs: number;
  messageRate: number;
  /** In lower case. */
  yesWords: ReadonlySet<string>;
  /** In lower case. */
  noWords: ReadonlySet<string>;
  maxResultChars: number;
}

export const CHAT_SETTING_DEFAULTS = {
  maxTurns: 6,
  maxMessages: 20,
  sessionTimeout: '30m',
  messageRate: 20,
  yesWords: ['yes', 'y', 'start', 'ok'],
  noWords: ['no', 'n', 'cancel', 'stop'],
  maxResultChars: 3_000,
  adapters: [],
} as const satisfies Omit<Required<ChatSettingsInput>, 'model'>;

/**
 * Applies the defaults and parses the duration.
 * @throws {ZelkovaError} `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveChatSettings(input: ChatSettingsInput = {}): ChatSettings {
  const model = input.model ?? null;
  if (model !== null && (typeof model !== 'string' || !isValidName(model))) {
    throw new ZelkovaError('invalid_input', 'The setting chat.model is not a valid model name.', { setting: 'chat.model' });
  }
  return {
    model,
    maxTurns: positiveInteger('chat.maxTurns', input.maxTurns ?? CHAT_SETTING_DEFAULTS.maxTurns),
    maxMessages: positiveInteger('chat.maxMessages', input.maxMessages ?? CHAT_SETTING_DEFAULTS.maxMessages),
    sessionTimeoutMs: positiveDuration('chat.sessionTimeout', input.sessionTimeout ?? CHAT_SETTING_DEFAULTS.sessionTimeout),
    messageRate: positiveInteger('chat.messageRate', input.messageRate ?? CHAT_SETTING_DEFAULTS.messageRate),
    yesWords: words('chat.yesWords', input.yesWords ?? CHAT_SETTING_DEFAULTS.yesWords),
    noWords: words('chat.noWords', input.noWords ?? CHAT_SETTING_DEFAULTS.noWords),
    maxResultChars: positiveInteger('chat.maxResultChars', input.maxResultChars ?? CHAT_SETTING_DEFAULTS.maxResultChars),
  };
}

function positiveInteger(setting: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must be a whole number of 1 or more.`, { setting });
  }
  return value;
}

function words(setting: string, value: readonly string[]): ReadonlySet<string> {
  const list = value.map((word) => word.trim().toLowerCase());
  if (list.length === 0 || list.some((word) => word === '')) {
    throw new ZelkovaError('invalid_input', `The setting ${setting} must hold one word or more, and no empty word.`, { setting });
  }
  return new Set(list);
}
