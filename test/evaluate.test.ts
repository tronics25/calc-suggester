import { describe, expect, it } from 'vitest';
import { evaluateFormula, evaluateFormulaWithOverrides, EvalError, type EvalLookup } from '../src/eval/evaluate';
import { effectiveAssumedValue } from '../src/model/types';
import type { Element, ValueElement } from '../src/model/types';

describe('effectiveAssumedValue (assumedValue is optional, defaults to the range midpoint)', () => {
  it('returns the explicit assumed value when set', () => {
    const el: ValueElement = { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1, assumedValue: 42 };
    expect(effectiveAssumedValue(el)).toBe(42);
  });

  it('falls back to the midpoint of the range when unset', () => {
    const el: ValueElement = { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 };
    expect(effectiveAssumedValue(el)).toBe(50);
  });

  it('uses evaluateFormula with the midpoint fallback when a referenced value has no assumed value', () => {
    const elements: Record<string, Element> = {
      x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1 },
      doubled: { kind: 'formula', name: 'doubled', componentId: '', expression: 'x * 2', requiredPrecision: 3, preferredDataType: 'INT32' }
    };
    const lookup: EvalLookup = {
      get: (n) => elements[n],
      getExpression: (n) => {
        const el = elements[n];
        if (el.kind !== 'formula') throw new Error('not formula');
        return el.expression;
      }
    };
    expect(evaluateFormula('doubled', lookup)).toBe(100); // (0+100)/2 * 2
  });
});

describe('evaluateFormulaWithOverrides (live parameter input, does not mutate registered data)', () => {
  const elements: Record<string, Element> = {
    x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1, assumedValue: 10 },
    y: { kind: 'value', name: 'y', componentId: '', range: { min: 0, max: 100 }, dataType: 'INT32', scale: 1, assumedValue: 5 },
    sum: { kind: 'formula', name: 'sum', componentId: '', expression: 'x + y', requiredPrecision: 2, preferredDataType: 'INT32' }
  };
  const lookup: EvalLookup = {
    get: (n) => elements[n],
    getExpression: (n) => {
      const el = elements[n];
      if (el.kind !== 'formula') throw new Error('not formula');
      return el.expression;
    }
  };

  it('uses the overridden values instead of the stored assumed values', () => {
    expect(evaluateFormulaWithOverrides('sum', lookup, { x: 1, y: 2 })).toBe(3);
  });

  it('falls back to the stored assumed value for any parameter not overridden', () => {
    expect(evaluateFormulaWithOverrides('sum', lookup, { x: 1 })).toBe(6); // 1 + stored y(5)
  });

  it('does not mutate the underlying elements', () => {
    evaluateFormulaWithOverrides('sum', lookup, { x: 999 });
    expect((elements.x as ValueElement).assumedValue).toBe(10);
  });
});

describe('evaluateFormula (chain evaluation, FR-08 / FR-19a)', () => {
  it('evaluates a formula referencing a value element via its assumed value', () => {
    const elements: Record<string, Element> = {
      rpm: {
        kind: 'value',
        name: 'rpm',
        componentId: '',
        range: { min: 0, max: 6000 },
        dataType: 'INT32',
        scale: 100,
        assumedValue: 3000
      },
      omega: {
        kind: 'formula',
        name: 'omega',
        componentId: '',
        expression: 'rpm * 2 * PI / 60',
        requiredPrecision: 6,
        preferredDataType: 'INT32'
      }
    };
    const lookup: EvalLookup = {
      get: (n) => elements[n],
      getExpression: (n) => {
        const el = elements[n];
        if (el.kind !== 'formula') throw new Error('not formula');
        return el.expression;
      }
    };
    expect(evaluateFormula('omega', lookup)).toBeCloseTo((3000 * 2 * Math.PI) / 60, 10);
  });

  it('chains through a referenced formula using its own resolved inputs', () => {
    const elements: Record<string, Element> = {
      x: {
        kind: 'value',
        name: 'x',
        componentId: '',
        range: { min: 0, max: 10 },
        dataType: 'INT32',
        scale: 100,
        assumedValue: 3
      },
      y: {
        kind: 'value',
        name: 'y',
        componentId: '',
        range: { min: 0, max: 10 },
        dataType: 'INT32',
        scale: 100,
        assumedValue: 4
      },
      dist: {
        kind: 'formula',
        name: 'dist',
        componentId: '',
        expression: 'sqrt(x * x + y * y)',
        requiredPrecision: 6,
        preferredDataType: 'INT32'
      },
      doubled: {
        kind: 'formula',
        name: 'doubled',
        componentId: '',
        expression: 'dist * 2',
        requiredPrecision: 6,
        preferredDataType: 'INT32'
      }
    };
    const lookup: EvalLookup = {
      get: (n) => elements[n],
      getExpression: (n) => {
        const el = elements[n];
        if (el.kind !== 'formula') throw new Error('not formula');
        return el.expression;
      }
    };
    expect(evaluateFormula('doubled', lookup)).toBeCloseTo(10, 10);
  });

  it('throws EvalError when a cycle is encountered during evaluation', () => {
    const elements: Record<string, Element> = {
      a: {
        kind: 'formula',
        name: 'a',
        componentId: '',
        expression: 'b + 1',
        requiredPrecision: 6,
        preferredDataType: 'INT32'
      },
      b: {
        kind: 'formula',
        name: 'b',
        componentId: '',
        expression: 'a + 1',
        requiredPrecision: 6,
        preferredDataType: 'INT32'
      }
    };
    const lookup: EvalLookup = {
      get: (n) => elements[n],
      getExpression: (n) => {
        const el = elements[n];
        if (el.kind !== 'formula') throw new Error('not formula');
        return el.expression;
      }
    };
    expect(() => evaluateFormula('a', lookup)).toThrow(EvalError);
  });
});
