import { Workflow } from '@zelkovajs/core';
import type { WorkflowContext } from '@zelkovajs/core';
import { z } from 'zod';

export const GreetingInput = z.object({
  name: z.string().min(1).max(100).describe('The name of the person to greet'),
});
export type GreetingInput = z.infer<typeof GreetingInput>;

/** The result of a run. */
export interface GreetingResult {
  message: string;
}

/** Writes a greeting. The workflow needs no model and no database of the application. */
@Workflow({
  name: 'greeting',
  description: 'Write a greeting for a person',
  input: GreetingInput,
  version: 1,
  permissions: ['greetings:run'],
})
export class Greeting {
  async run(input: GreetingInput, ctx: WorkflowContext): Promise<GreetingResult> {
    const message = await ctx.step('write-greeting', async () => `Hello, ${input.name}.`);
    return { message };
  }
}
