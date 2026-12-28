import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { ModelAdapter, ModelImage } from '@zelkovajs/adapter-kit/contracts';

import { LlmClient, Workflow } from '../../src/index.js';
import { createTestingModule, scriptedLlm } from '../../src/testing/index.js';
import type { TestingModule } from '../../src/testing/index.js';

import { DescribePhoto } from './support/model-images.js';

// The images of a model call. Each test uses a scripted model. No test calls the API of a model vendor.

/** The images of the next model call. The workflow reads them, so a test can give a wrong value. */
let images: unknown;

@Workflow({ name: 'look', description: 'Sends the images of the test.', input: z.object({}), version: 1, permissions: ['photos:run'] })
class Look {
  constructor(private readonly llm: LlmClient) {}

  run(): Promise<unknown> {
    return this.llm.generate('look', { instructions: 'Look.', input: 'What is this?', images: images as ModelImage[] });
  }
}

const modules: TestingModule[] = [];

afterEach(async () => {
  for (const made of modules.splice(0)) await made.close();
});

async function testing(llm: ModelAdapter = scriptedLlm([{ text: 'A cat.' }])): Promise<TestingModule> {
  const made = await createTestingModule({ workflows: [Look, DescribePhoto], tools: [], llm });
  modules.push(made);
  return made;
}

describe('the images of a model call', () => {
  it('sends the image of the documentation before the text', async () => {
    const t = await testing();
    const run = await t.start('describe-photo', { url: 'https://example.com/cat.jpg' });
    expect(run.result).toEqual({ text: 'A cat.' });
    expect(t.modelCalls(run)[0]!.request.messages).toEqual([{
      role: 'user',
      content: [{ type: 'image', image: { url: 'https://example.com/cat.jpg' } }, { type: 'text', text: 'What does this photo show?' }],
    }]);
  });

  it('sends images with a URL and with data in their order, and nothing for an empty list', async () => {
    const t = await testing(scriptedLlm([{ text: 'Two cats.' }, { text: 'Nothing.' }]));
    images = [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }, { url: 'https://example.com/cat.jpg' }];
    const both = await t.start('look', {});
    expect(t.modelCalls(both)[0]!.request.messages[0]!.content).toEqual([
      { type: 'image', image: { mediaType: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'image', image: { url: 'https://example.com/cat.jpg' } },
      { type: 'text', text: 'What is this?' },
    ]);
    images = [];
    const none = await t.start('look', {});
    expect(t.modelCalls(none)[0]!.request.messages[0]!.content).toEqual([{ type: 'text', text: 'What is this?' }]);
  });

  it.each([
    ['not a list', { url: 'https://example.com/cat.jpg' }],
    ['no object', ['https://example.com/cat.jpg']],
    ['an http URL', [{ url: 'http://example.com/secret.jpg' }]],
    ['a data URL', [{ url: 'data:image/png;base64,secret' }]],
    ['no URL', [{ url: 'secret' }]],
    ['a URL with a line end', [{ url: 'https://example.com/secret.jpg\n' }]],
    ['a URL without a host', [{ url: 'https://:secret' }]],
    ['a URL and data', [{ url: 'https://example.com/secret.jpg', mediaType: 'image/png', data: 'AAAA' }]],
    ['a wrong media type', [{ mediaType: 'image/tiff', data: 'AAAA' }]],
    ['no media type', [{ data: 'AAAA' }]],
    ['empty data', [{ mediaType: 'image/png', data: '' }]],
    ['base64 that was cut off', [{ mediaType: 'image/png', data: 'iVBORw0KGgo' }]],
    ['data that is not base64', [{ mediaType: 'image/png', data: 'data:image/png;base64,secret' }]],
  ])('refuses %s before the model call, and does not show the value', async (_name, wrong) => {
    const t = await testing();
    images = wrong;
    const run = await t.start('look', {});
    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'invalid_input', message: expect.stringMatching(/^Image 1 of the model call|^The field images/) as string });
    expect(JSON.stringify(run.error)).not.toContain('secret');
    expect(t.modelCalls(run)).toEqual([]);
  });

  it.each([{ images: false }, {}])('refuses an image for a model with the capabilities %o', async (support) => {
    const capabilities = { tools: true, structuredOutput: false, contextTokens: 1_000, ...support };
    const t = await testing({ ...scriptedLlm([{ text: 'A cat.' }]), capabilities });
    images = [{ url: 'https://example.com/cat.jpg' }];
    const refused = await t.start('look', {});
    expect(refused.error).toMatchObject({ code: 'invalid_input', message: 'The model "default" does not support images.' });
    expect(t.modelCalls(refused)).toEqual([]);
    images = undefined;
    expect((await t.start('look', {})).status).toBe('succeeded');
  });
});
