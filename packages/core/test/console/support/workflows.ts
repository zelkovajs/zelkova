import { z } from 'zod';

import { Workflow } from '../../../src/runtime/index.js';

// A workflow of the console tests only. Its input has a list of strings and a
// multi-select enum, so its form shows the array field and the checkbox group.
// `uniqueItems` makes the enum list a multi-select for react-jsonschema-form.
const input = z.object({
  recipients: z.array(z.string().min(1)).min(1).meta({ title: 'Recipients' }),
  sections: z
    .array(z.enum(['sales', 'support', 'hiring']))
    .min(1)
    .meta({ title: 'Sections', uniqueItems: true }),
});

@Workflow({ name: 'team-digest', description: 'Sends the team digest.', input, version: 1, permissions: ['reports:run'] })
export class TeamDigest {
  async run(): Promise<unknown> {
    return null;
  }
}
