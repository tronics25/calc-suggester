import { describe, expect, it } from 'vitest';
import { validateElement } from '../src/model/validation';
import type { FormulaElement, FunctionElement, ValueElement } from '../src/model/types';

function value(overrides: Partial<ValueElement>): ValueElement {
  return {
    kind: 'value',
    name: 'x',
    componentId: '',
    range: { min: 0, max: 100 },
    dataType: 'INT32',
    scale: 1,
    assumedValue: 10,
    ...overrides
  };
}

function fn(overrides: Partial<FunctionElement>): FunctionElement {
  return {
    kind: 'function',
    name: 'sqrt_i32',
    componentId: '',
    mathFunction: 'sqrt',
    argType: 'INT32',
    argScale: 1,
    argRange: { min: 0, max: 1000 },
    returnType: 'INT32',
    returnScale: 1,
    ...overrides
  };
}

function formula(overrides: Partial<FormulaElement>): FormulaElement {
  return {
    kind: 'formula',
    name: 'f',
    componentId: '',
    expression: 'x',
    requiredPrecision: 6,
    preferredDataType: 'INT32',
    ...overrides
  };
}

describe('validateElement (FR-02a and basic range sanity)', () => {
  it('accepts a value element whose assumed value lies within range', () => {
    expect(validateElement(value({ range: { min: 0, max: 100 }, assumedValue: 50 }))).toBeUndefined();
  });

  it('rejects a value element whose assumed value is outside the range (FR-02a)', () => {
    const message = validateElement(value({ range: { min: 0, max: 100 }, assumedValue: 150 }));
    expect(message).toMatch(/想定値/);
  });

  it('rejects a value element whose range is reversed (min > max)', () => {
    const message = validateElement(value({ range: { min: 100, max: 0 }, assumedValue: 50 }));
    expect(message).toMatch(/値域/);
  });

  it('rejects a function element whose argument range is reversed', () => {
    const message = validateElement(fn({ argRange: { min: 1000, max: 0 } }));
    expect(message).toMatch(/引数の有効範囲/);
  });

  it('accepts a well-formed function element', () => {
    expect(validateElement(fn({ argRange: { min: 0, max: 1000 } }))).toBeUndefined();
  });

  it('accepts a value element with no assumed value at all (now optional)', () => {
    const el = value({ range: { min: 0, max: 100 } });
    delete (el as { assumedValue?: number }).assumedValue;
    expect(validateElement(el)).toBeUndefined();
  });

  it('rejects a value element whose scale is zero (would crash deep in fraction math)', () => {
    const message = validateElement(value({ scale: 0 }));
    expect(message).toMatch(/スケール係数/);
  });

  it('rejects a value element whose scale is negative', () => {
    const message = validateElement(value({ scale: -100 }));
    expect(message).toMatch(/スケール係数/);
  });

  it('rejects a function element whose argScale is zero or negative', () => {
    expect(validateElement(fn({ argScale: 0 }))).toMatch(/引数の倍率/);
    expect(validateElement(fn({ argScale: -1 }))).toMatch(/引数の倍率/);
  });

  it('rejects a function element whose returnScale is zero or negative', () => {
    expect(validateElement(fn({ returnScale: 0 }))).toMatch(/戻り値の倍率/);
    expect(validateElement(fn({ returnScale: -1 }))).toMatch(/戻り値の倍率/);
  });

  it('rejects a formula element with a negative requiredPrecision', () => {
    const message = validateElement(formula({ requiredPrecision: -1 }));
    expect(message).toMatch(/要求精度/);
  });

  it('accepts a formula element with requiredPrecision of 0', () => {
    expect(validateElement(formula({ requiredPrecision: 0 }))).toBeUndefined();
  });

  it('rejects an element that has a blockName but no visibility (Public/Private must be specified)', () => {
    const message = validateElement(value({ blockName: 'blockA', visibility: undefined }));
    expect(message).toMatch(/公開範囲/);
  });

  it('accepts an element with a blockName and a valid visibility', () => {
    expect(validateElement(value({ blockName: 'blockA', visibility: 'public' }))).toBeUndefined();
    expect(validateElement(value({ blockName: 'blockA', visibility: 'private' }))).toBeUndefined();
  });

  it('accepts an element with no blockName at all (component root, visibility irrelevant)', () => {
    expect(validateElement(value({}))).toBeUndefined();
  });

  it('rejects a value element whose scaled range overflows its declared data type', () => {
    // INT8 の表現範囲は [-128, 127]。値域を100倍すると [0, 10000] となり、大幅に超過する
    const message = validateElement(value({ range: { min: 0, max: 100 }, scale: 100, dataType: 'INT8', assumedValue: 10 }));
    expect(message).toMatch(/INT8/);
    expect(message).toMatch(/表現範囲/);
  });

  it('accepts a value element whose scaled range exactly fits the boundary of its data type', () => {
    // INT8 の表現範囲は [-128, 127]。スケール1で値域をちょうどその境界に合わせる
    expect(validateElement(value({ range: { min: -128, max: 127 }, scale: 1, dataType: 'INT8', assumedValue: 0 }))).toBeUndefined();
  });

  it('rejects a value element that overflows its data type by just one at the boundary', () => {
    const message = validateElement(value({ range: { min: -128, max: 128 }, scale: 1, dataType: 'INT8', assumedValue: 0 }));
    expect(message).toMatch(/INT8/);
  });

  it('accepts a value element whose scaled range fits comfortably within a wider data type', () => {
    expect(validateElement(value({ range: { min: 0, max: 100 }, scale: 100, dataType: 'INT32', assumedValue: 10 }))).toBeUndefined();
  });

  it('rejects a function element whose scaled argument range overflows its declared argument type', () => {
    const message = validateElement(fn({ argRange: { min: 0, max: 1000 }, argScale: 1000000, argType: 'INT16' }));
    expect(message).toMatch(/INT16/);
    expect(message).toMatch(/引数/);
  });

  it('accepts a function element whose scaled argument range fits its declared argument type', () => {
    expect(validateElement(fn({ argRange: { min: 0, max: 1000 }, argScale: 1, argType: 'INT16' }))).toBeUndefined();
  });
});
