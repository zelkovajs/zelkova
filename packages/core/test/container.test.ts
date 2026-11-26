import 'reflect-metadata';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Container, Injectable, LlmClient, METADATA_SETTINGS, Workflow } from '../src/index.js';

const WorkflowOf = (name: string) =>
  Workflow({ name, description: 'A test workflow.', input: z.object({}), version: 1, permissions: ['reports:run'] });

class Labels {}

@Injectable()
class Formatter {
  constructor(readonly labels: Labels) {}
}

const container = (options: Partial<ConstructorParameters<typeof Container>[0]>) =>
  new Container({ workflows: [], providers: [], contexts: [], adapters: [], hasModels: true, ...options });

describe('the container', () => {
  it('makes one instance of each class, with its providers', () => {
    @WorkflowOf('report')
    class Report {
      constructor(readonly formatter: Formatter, readonly labels: Labels) {}
      async run(): Promise<unknown> {
        return null;
      }
    }
    const made = container({ workflows: [Report], providers: [Labels, Formatter] });
    expect(made.check()).toEqual([]);
    const report = made.get(Report);
    expect(report).toBe(made.get(Report));
    expect(report.formatter.labels).toBe(report.labels);
  });

  it('gives a workflow the LlmClient of the LLM provider', () => {
    class Client extends LlmClient {
      generate = (() => Promise.reject(new Error('unused'))) as LlmClient['generate'];
    }
    @WorkflowOf('drafter')
    class Drafter {
      constructor(readonly llm: LlmClient) {}
      async run(): Promise<unknown> {
        return null;
      }
    }
    const made = container({ workflows: [Drafter] });
    expect(made.check()).toEqual([]);
    const client = new Client();
    made.provideLlm(() => client);
    expect(made.get(Drafter).llm).toBe(client);
  });

  it('refuses a provider that asks for the LlmClient or a class that is not a provider', () => {
    @Injectable()
    class Leaky {
      constructor(readonly llm: LlmClient, readonly labels: Labels) {}
    }
    expect(container({ providers: [Leaky] }).check()).toEqual([
      'The provider Leaky asks for LlmClient in constructor parameter 0. A provider may inject only other providers. It cannot reach data or models.',
      'The provider Leaky asks for the class Labels, which is not in the providers list, in constructor parameter 1. ' +
        'A provider may inject only other providers. It cannot reach data or models.',
    ]);
  });

  it('names the first class whose constructor parameters carry no types, and the settings to turn on', () => {
    class Bundled {
      constructor(readonly labels: Labels) {}
      async run(): Promise<unknown> {
        return null;
      }
    }
    WorkflowOf('bundled')(Bundled);
    // A bundler built on esbuild leaves no metadata. This test removes it.
    Reflect.deleteMetadata('design:paramtypes', Bundled);
    class Second {
      constructor(readonly labels: Labels) {}
    }
    expect(container({ workflows: [Bundled], providers: [Second] }).check()).toEqual([
      `The workflow "bundled" (class Bundled) has constructor parameters that carry no types. ${METADATA_SETTINGS}`,
    ]);
  });

  it('prints a circle of providers', () => {
    class First {}
    class Second {}
    Reflect.defineMetadata('design:paramtypes', [Second], First);
    Reflect.defineMetadata('design:paramtypes', [First], Second);
    Object.defineProperty(First, 'length', { value: 1 });
    Object.defineProperty(Second, 'length', { value: 1 });
    expect(container({ providers: [First, Second] }).check()).toEqual([
      'The providers depend on each other in a circle: First -> Second -> First.',
    ]);
  });
});
