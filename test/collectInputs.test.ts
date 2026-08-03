import { describe, expect, it } from 'vitest';
import { collectLeafValueNames } from '../src/eval/collectInputs';
import type { Element } from '../src/model/types';

function lookupOf(elements: Record<string, Element>) {
  return { get: (name: string) => elements[name], hasFunctionKind: () => false };
}

describe('collectLeafValueNames', () => {
  it('collects value elements referenced directly by a formula', () => {
    const elements: Record<string, Element> = {
      x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 },
      y: { kind: 'value', name: 'y', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 },
      f: { kind: 'formula', name: 'f', componentId: '', expression: 'x + y', requiredPrecision: 2, preferredDataType: 'INT32' }
    };
    const names = collectLeafValueNames('f', lookupOf(elements));
    expect([...names].sort()).toEqual(['x', 'y']);
  });

  it('recurses transparently through referenced formulas', () => {
    const elements: Record<string, Element> = {
      x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 },
      y: { kind: 'value', name: 'y', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 },
      inner: { kind: 'formula', name: 'inner', componentId: '', expression: 'sqrt(x)', requiredPrecision: 2, preferredDataType: 'INT32' },
      outer: { kind: 'formula', name: 'outer', componentId: '', expression: 'inner + y', requiredPrecision: 2, preferredDataType: 'INT32' }
    };
    const names = collectLeafValueNames('outer', lookupOf(elements));
    expect([...names].sort()).toEqual(['x', 'y']);
  });

  it('deduplicates a value referenced multiple times through different paths', () => {
    const elements: Record<string, Element> = {
      x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 },
      a: { kind: 'formula', name: 'a', componentId: '', expression: 'x * 2', requiredPrecision: 2, preferredDataType: 'INT32' },
      b: { kind: 'formula', name: 'b', componentId: '', expression: 'x * 3', requiredPrecision: 2, preferredDataType: 'INT32' },
      f: { kind: 'formula', name: 'f', componentId: '', expression: 'a + b', requiredPrecision: 2, preferredDataType: 'INT32' }
    };
    const names = collectLeafValueNames('f', lookupOf(elements));
    expect([...names]).toEqual(['x']);
  });

  it('does not include registered function elements as leaf inputs', () => {
    const elements: Record<string, Element> = {
      x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 },
      sqrt_i32: {
        kind: 'function',
        name: 'sqrt_i32',
        componentId: '',
        mathFunction: 'sqrt',
        argType: 'INT32',
        argScale: 1,
        argRange: { min: 0, max: 1000 },
        returnType: 'INT32',
        returnScale: 1,
        precision: 6
      },
      f: { kind: 'formula', name: 'f', componentId: '', expression: 'sqrt_i32(x)', requiredPrecision: 2, preferredDataType: 'INT32' }
    };
    const names = collectLeafValueNames('f', lookupOf(elements));
    expect([...names]).toEqual(['x']);
  });
});
