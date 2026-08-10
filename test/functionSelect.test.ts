import { describe, expect, it } from 'vitest';
import { selectFunction } from '../src/codegen/functionSelect';
import { Fraction } from '../src/codegen/fraction';
import type { FunctionElement } from '../src/model/types';

function fn(overrides: Partial<FunctionElement> & Pick<FunctionElement, 'name' | 'mathFunction'>): FunctionElement {
  return {
    kind: 'function',
    componentId: '',
    argType: 'INT32',
    argScale: 1,
    argRange: { min: -1000000, max: 1000000 },
    returnType: 'INT32',
    returnScale: 1,
    ...overrides
  };
}

describe('selectFunction — alternatives (複数案の元になる情報)', () => {
  it('returns no alternatives when only one candidate covers the range', () => {
    const sqrtI32 = fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argRange: { min: 0, max: 1000 } });
    const selection = selectFunction('sqrt', { min: 0, max: 100 }, Fraction.of(1), [sqrtI32]);
    expect(selection).toBeDefined();
    expect(selection?.element.name).toBe('sqrt_i32');
    expect(selection?.alternatives).toEqual([]);
  });

  it('lists other covering candidates as alternatives (not the chosen one)', () => {
    const sqrtI32 = fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argRange: { min: 0, max: 1000 } });
    const sqrtI64 = fn({ name: 'sqrt_i64', mathFunction: 'sqrt', argScale: 1000, argRange: { min: 0, max: 1000 } });
    const selection = selectFunction('sqrt', { min: 0, max: 100 }, Fraction.of(1), [sqrtI32, sqrtI64]);
    expect(selection).toBeDefined();
    // argNaturalScale=1 が sqrt_i32(argScale=1) と一致するため、そちらが優先して選ばれる
    expect(selection?.element.name).toBe('sqrt_i32');
    expect(selection?.alternatives.map((a) => a.name)).toEqual(['sqrt_i64']);
  });

  it('excludes non-covering candidates from both the chosen element and alternatives', () => {
    const narrow = fn({ name: 'sqrt_narrow', mathFunction: 'sqrt', argRange: { min: 0, max: 10 } });
    const wide = fn({ name: 'sqrt_wide', mathFunction: 'sqrt', argRange: { min: 0, max: 1000 } });
    const selection = selectFunction('sqrt', { min: 0, max: 100 }, Fraction.of(1), [narrow, wide]);
    expect(selection?.element.name).toBe('sqrt_wide');
    expect(selection?.alternatives).toEqual([]);
  });

  it('excludes candidates of a different mathFunction from alternatives', () => {
    const sqrtI32 = fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argRange: { min: 0, max: 1000 } });
    const absI32 = fn({ name: 'abs_i32', mathFunction: 'abs', argRange: { min: 0, max: 1000 } });
    const selection = selectFunction('sqrt', { min: 0, max: 100 }, Fraction.of(1), [sqrtI32, absI32]);
    expect(selection?.element.name).toBe('sqrt_i32');
    expect(selection?.alternatives).toEqual([]);
  });

  it('returns undefined (no selection at all) when no candidate covers the range', () => {
    const sqrtI32 = fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argRange: { min: 0, max: 10 } });
    const selection = selectFunction('sqrt', { min: 0, max: 100 }, Fraction.of(1), [sqrtI32]);
    expect(selection).toBeUndefined();
  });
});
