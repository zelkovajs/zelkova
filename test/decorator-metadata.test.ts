import 'reflect-metadata';
import { describe, expect, it } from 'vitest';

// Dependency injection reads constructor parameter types from decorator
// metadata. This test fails if the test transform drops that metadata.
const Injectable = (): ClassDecorator => () => {};

class Dependency {}

@Injectable()
class Consumer {
  constructor(
    readonly dependency: Dependency,
    readonly count: number,
  ) {}
}

describe('decorator metadata', () => {
  it('keeps the constructor parameter types under the test transform', () => {
    const types: unknown = Reflect.getMetadata('design:paramtypes', Consumer);
    expect(types).toEqual([Dependency, Number]);
  });
});
