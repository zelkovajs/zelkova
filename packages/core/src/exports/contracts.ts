// The interfaces for the authors of an adapter or a model provider.
// `@zelkovajs/core/contracts` exports this file. A first-party integration, such as
// `@zelkovajs/adapter-postgres`, imports only from here and from `@zelkovajs/core`.
export * from '../contracts/index.js';
export * from '../data/index.js';
export * from '../llm/index.js';
