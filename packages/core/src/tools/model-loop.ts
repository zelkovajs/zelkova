import { z } from 'zod';

import { ZelkovaError } from '../contracts/index.js';
import type { AccountId, Caller } from '../contracts/index.js';
import { LlmClient, callCostOf } from '../llm/index.js';
import type {
  ChatClient,
  ChatRequest,
  GenerateRequest,
  GenerateResult,
  LlmProvider,
  TurnInput,
  Usage,
} from '../llm/index.js';
import { IMAGE_MEDIA_TYPES } from '@zelkovajs/adapter-kit/contracts';
import type { ContentPart, Message, ModelConfig, ModelRequest, ModelResponse } from '@zelkovajs/adapter-kit/contracts';
import type { RunHooks } from '../runtime/index.js';

import type { ModelToolResult, ModelToolSet, ToolsModule } from './types.js';

// The tool loop of a model. The
// runtime group runs it. The LLM provider checks and sends one model turn at a time.

/** What the tool loop needs from the LLM provider. */
export type ModelTurns = Pick<LlmProvider, 'defaults' | 'modelOf' | 'turn'>;

export interface ModelClientOptions {
  llm: ModelTurns;
  /** The turns and the tool calls are sub-steps of the run, and an approval is a wait of the run. */
  hooks: Pick<RunHooks, 'current' | 'reserveStep' | 'subStep' | 'approval' | 'restriction'>;
  /** The tools that a model call offers. Without it, a model call that offers tools fails with `internal`. */
  tools?: Pick<ToolsModule, 'forModel'>;
}

/** One turn of a model call: the fields of `TurnInput` that the loop knows. */
type RunTurn = (turn: Pick<TurnInput, 'model' | 'call' | 'step' | 'request'>) => Promise<ModelResponse>;

/** The `LlmClient` of the workflows. Each model call runs the tool loop in the run. */
export function modelClient(options: ModelClientOptions): LlmClient {
  const { llm, hooks } = options;

  /** The tool set of a model call, or `undefined` if the call offers no tools. */
  const offer = (request: GenerateRequest<z.ZodTypeAny | undefined>, modelName: string): ModelToolSet | undefined => {
    if (request.tools === undefined) return undefined;
    if (!Array.isArray(request.tools) || !request.tools.every((tool) => typeof tool === 'string')) {
      throw new ZelkovaError('invalid_input', 'The field tools of a model call must be a list of tool names.', { model: modelName, field: 'tools' });
    }
    if (request.tools.length === 0) return undefined;
    if (options.tools === undefined) throw new ZelkovaError('internal', 'The model client has no tools module.', { model: modelName });
    return options.tools.forModel(request.tools, request.approval !== undefined ? { approval: request.approval } : {});
  };

  /**
   * One tool call of the model: the check in the sub-step `<step>/check`, the approval
   * wait `<step>/approval` when the check asks for one, and the run in the sub-step
   * `<step>`. Each part saves its result, so a replay does not do the part again.
   */
  const callTool = async (step: string, toolCall: ToolCallPart, toolSet: ModelToolSet): Promise<ModelToolResult> => {
    const checked = await hooks.subStep(`${step}/check`, () => toolSet.check(toolCall.name, toolCall.input));
    if (!checked.ok) return checked;
    let approver: AccountId | undefined;
    if (checked.approval !== null) {
      // The wait is outside each step, so the run can stop until a person answers.
      const answer = await hooks.approval(`${step}/approval`, checked.approval.question, checked.approval.rule, toolCall.name);
      if (!answer.approve) {
        const message = answer.note ?? `A person declined the call of the tool "${toolCall.name}".`;
        return { ok: false, error: { code: 'approval_refused', message } };
      }
      approver = answer.approver;
    }
    return hooks.subStep(step, () => toolSet.run(toolCall.name, toolCall.input, approver !== undefined ? { approver } : {}));
  };

  return new LoopClient(async (name, request) => {
    // The call runs at the workflow level, with a name that is new in the run.
    if (typeof name !== 'string' || name === '') throw new ZelkovaError('internal', 'A model call needs a name.');
    const current = hooks.current();
    if (current.step !== null) {
      throw new ZelkovaError('internal', `The model call "${name}" runs inside the step "${current.step}". Call generate from the workflow code.`, {
        call: name,
      });
    }
    // A step and a model call share the names of the run, so their saved results cannot collide.
    hooks.reserveStep(name);
    const run = { id: current.runId, workflow: current.workflow };
    return generate(llm, name, request, [], offer, callTool, (turn) =>
      llm.turn({
        ...turn,
        caller: current.caller,
        run: {
          ...run,
          save: (send) => hooks.subStep(turn.step, () => send(hooks.current().signal)),
          restriction: () => hooks.restriction(),
        },
      }),
    );
  });
}

/** The model client of the chat session manager for one caller: no run, no tools and no saved turns. */
export function chatClient(llm: ModelTurns, caller: Caller): ChatClient {
  return {
    generate: ((request: ChatRequest<z.ZodTypeAny | undefined>) => {
      if (typeof request !== 'object' || request === null) return Promise.reject(new ZelkovaError('invalid_input', 'A model call needs a request.'));
      if ((request as GenerateRequest<undefined>).tools !== undefined || (request as GenerateRequest<undefined>).approval !== undefined) {
        return Promise.reject(new ZelkovaError('invalid_input', 'A chat call offers no tools.', { field: 'tools' }));
      }
      const messages = request.messages ?? [];
      if (!Array.isArray(messages)) {
        return Promise.reject(new ZelkovaError('invalid_input', 'The field messages of a chat call must be a list.', { field: 'messages' }));
      }
      // The call offers no tools, so the loop calls neither `offer` nor `callTool` with a tool set.
      return generate(llm, 'chat', request, messages, () => undefined, () => Promise.reject(new ZelkovaError('internal', 'A chat call offers no tools.')), (turn) =>
        llm.turn({ ...turn, caller, run: null }),
      );
    }) as ChatClient['generate'],
  };
}

type ToolCallPart = Extract<ContentPart, { type: 'tool_call' }>;

/**
 * The model call of a workflow or of a chat: the check that the model is registered, the
 * turns, the tool calls and the structured output. `history` comes before the input. The
 * provider runs its checks before each turn.
 */
async function generate(
  llm: ModelTurns,
  name: string,
  request: GenerateRequest<z.ZodTypeAny | undefined>,
  history: readonly Message[],
  offer: (request: GenerateRequest<z.ZodTypeAny | undefined>, modelName: string) => ModelToolSet | undefined,
  callTool: (step: string, toolCall: ToolCallPart, toolSet: ModelToolSet) => Promise<ModelToolResult>,
  runTurn: RunTurn,
): Promise<GenerateResult<unknown>> {
  if (typeof request !== 'object' || request === null) throw new ZelkovaError('invalid_input', 'A model call needs a request.');
  // The first part of the check of the model: the model is registered.
  const modelName = request.model ?? llm.defaults.model;
  const model = llm.modelOf(modelName);
  if (model === undefined) {
    throw new ZelkovaError('invalid_input', `The model "${modelName}" is not registered.`, { model: modelName });
  }
  // The tools module checks each name. A model call with an empty list offers no tools.
  const toolSet = offer(request, modelName);
  if (typeof request.instructions !== 'string') {
    throw new ZelkovaError('invalid_input', 'A model call needs instructions as a string.', { model: modelName });
  }
  const maxTurns = positive('maxTurns', request.maxTurns ?? llm.defaults.maxTurns);
  const maxOutputTokens = positive('maxOutputTokens', request.maxOutputTokens ?? llm.defaults.maxOutputTokens);

  const schema = request.output;
  let jsonSchema: object | undefined;
  if (schema !== undefined) {
    try {
      jsonSchema = z.toJSONSchema(schema) as object;
    } catch {
      throw new ZelkovaError('invalid_input', 'The output schema of the model call has no JSON Schema form.', { model: modelName });
    }
  }
  const nativeSchema = jsonSchema !== undefined && model.structuredOutput;
  const system = jsonSchema !== undefined && !nativeSchema
    ? `${request.instructions}\n\nReply with only a JSON value that matches this JSON Schema, and no other text:\n${JSON.stringify(jsonSchema)}`
    : request.instructions;

  const messages: Message[] = [...structuredClone(history), { role: 'user', content: [...imageParts(request.images, modelName), { type: 'text', text: inputText(request.input) }] }];
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
  let corrected = false;

  for (let k = 1; ; k += 1) {
    const step = `${name}/turn-${k}`;
    const modelRequest: ModelRequest = {
      system,
      messages: structuredClone(messages),
      ...(toolSet !== undefined ? { tools: toolSet.definitions.map((definition) => ({ ...definition })) } : {}),
      ...(nativeSchema ? { responseSchema: jsonSchema! } : {}),
      maxOutputTokens,
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };
    const response = await runTurn({ model: modelName, call: name, step, request: modelRequest });
    addUsage(usage, response.usage, model);
    messages.push({ role: 'assistant', content: response.content });

    const toolCalls = response.content.filter((part) => part.type === 'tool_call');
    const text = textOf(response.content);
    if (toolCalls.length > 0) {
      // No turn reads the results of the last turn, so its tool calls do not run.
      if (k >= maxTurns) return finish(text, 'max_turns', k);
      const results: ContentPart[] = [];
      for (const [index, toolCall] of toolCalls.entries()) {
        // The model asks for a tool, but the call offers none.
        const outcome = toolSet === undefined
          ? { ok: false as const, error: { code: 'invalid_input' as const, message: `The tool "${toolCall.name}" is not offered.` } }
          : await callTool(`${name}/tool-${k}-${index + 1}`, toolCall, toolSet);
        results.push({ type: 'tool_result', callId: toolCall.id, ...toolResult(outcome) });
      }
      messages.push({ role: 'tool', content: results });
      continue;
    }

    const stopReason = response.stopReason === 'max_tokens' ? 'max_tokens' : 'end';
    if (schema === undefined) return finish(text, stopReason, k);
    const parsed = parseOutput(schema, text);
    if (parsed.ok) return { ...finish(text, stopReason, k), output: parsed.value };
    if (corrected) {
      throw new ZelkovaError('non_retryable', `The model "${modelName}" did not return output that matches the schema.`, {
        reason: 'invalid_model_output',
        model: modelName,
        call: name,
      });
    }
    corrected = true;
    messages.push({
      role: 'user',
      content: [{
        type: 'text',
        text: `Your reply does not match the JSON Schema: ${parsed.problem}\nReply again with only a JSON value that matches the schema.`,
      }],
    });
  }

  function finish(text: string, stopReason: GenerateResult<unknown>['stopReason'], turns: number): GenerateResult<undefined> {
    // Without a schema the result has no `output` key, so a workflow can return the result as JSON.
    return { text, model: modelName, turns, stopReason, usage: { ...usage } } as GenerateResult<undefined>;
  }
}

type GenerateFn = (name: string, request: GenerateRequest<z.ZodTypeAny | undefined>) => Promise<GenerateResult<unknown>>;

class LoopClient extends LlmClient {
  constructor(private readonly fn: GenerateFn) {
    super();
  }

  override generate<S extends z.ZodTypeAny | undefined = undefined>(
    name: string,
    request: GenerateRequest<S>,
  ): Promise<GenerateResult<S extends z.ZodTypeAny ? z.infer<S> : undefined>> {
    return this.fn(name, request) as Promise<GenerateResult<S extends z.ZodTypeAny ? z.infer<S> : undefined>>;
  }
}

function positive(field: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ZelkovaError('invalid_input', `The field ${field} of a model call must be a whole number of 1 or more.`, { field });
  }
  return value;
}

/**
 * The parts of the images of a request. They come before the text, as the vendors recommend.
 * @throws {ZelkovaError} `invalid_input` for an image that no vendor accepts. The message does not hold the URL or the data.
 */
function imageParts(images: unknown, model: string): ContentPart[] {
  if (images === undefined) return [];
  if (!Array.isArray(images)) throw new ZelkovaError('invalid_input', 'The field images of a model call must be a list.', { model, field: 'images' });
  return (images as unknown[]).map((raw, index) => {
    const image = (typeof raw === 'object' && raw !== null ? raw : {}) as { url?: unknown; mediaType?: unknown; data?: unknown };
    if (typeof image.url === 'string' && image.data === undefined && /^https:\/\/\S+$/i.test(image.url) && URL.canParse(image.url)) {
      return { type: 'image', image: { url: image.url } };
    }
    const mediaType = IMAGE_MEDIA_TYPES.find((type) => type === image.mediaType);
    if (image.url === undefined && mediaType !== undefined && typeof image.data === 'string' && image.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
      return { type: 'image', image: { mediaType, data: image.data } };
    }
    throw new ZelkovaError(
      'invalid_input',
      `Image ${index + 1} of the model call must have an https "url", or "data" as base64 with a "mediaType" of ${IMAGE_MEDIA_TYPES.join(', ')}.`,
      { model, field: 'images', index },
    );
  });
}

/** A string goes to the model as it is. Other data goes as JSON. */
function inputText(input: unknown): string {
  if (typeof input === 'string') return input;
  const text = JSON.stringify(input);
  if (text === undefined) throw new ZelkovaError('invalid_input', 'The input of a model call is not JSON.');
  return text;
}

/** A value goes to the model as JSON. An error goes as `{ "error": { "code", "message" } }` with `isError: true`. */
function toolResult(outcome: ModelToolResult): { content: string; isError: boolean } {
  if (outcome.ok) return { content: JSON.stringify(outcome.value) ?? 'null', isError: false };
  return { content: JSON.stringify({ error: { code: outcome.error.code, message: outcome.error.message } }), isError: true };
}

function textOf(content: readonly ContentPart[]): string {
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
}

function addUsage(sum: Usage, usage: ModelResponse['usage'], prices: Pick<ModelConfig, 'price' | 'fallbackPrices'>): void {
  const cost = callCostOf(usage, prices);
  sum.inputTokens += cost.inputTokens;
  sum.outputTokens += cost.outputTokens;
  sum.cachedInputTokens += cost.cachedInputTokens;
  sum.costUsd += cost.costUsd;
}

/** Parses the final text as JSON and validates it with the schema. A code fence around the JSON is allowed. */
function parseOutput(schema: z.ZodTypeAny, text: string): { ok: true; value: unknown } | { ok: false; problem: string } {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, problem: 'the reply is not valid JSON.' };
  }
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, problem: z.prettifyError(result.error) };
}
