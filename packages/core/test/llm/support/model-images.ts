import type { ModelImage } from '@zelkovajs/core';
import { z } from 'zod';

import { LlmClient } from '../../../src/llm/index.js';
import { Workflow } from '../../../src/runtime/index.js';

// The documentation website imports the region of this file: docs/site/guides/model-images.md.
// The tests in ../images.test.ts run the workflow.

// #region send-images
@Workflow({
  name: 'describe-photo',
  description: 'Asks a model what a photo shows.',
  input: z.object({ url: z.string() }),
  version: 1,
  permissions: ['photos:run'],
})
export class DescribePhoto {
  constructor(private readonly llm: LlmClient) {}

  async run(input: { url: string }) {
    const images: ModelImage[] = [{ url: input.url }];
    const result = await this.llm.generate('describe', {
      instructions: 'Describe the photo in one sentence.',
      images,
      input: 'What does this photo show?',
    });
    return { text: result.text };
  }
}
// #endregion send-images
