import { describe, expect, it } from 'vitest';
import { applyAngleAwareMathFunction, evaluateFormula, evaluateFormulaWithOverrides, evaluateExpr, EvalError, type EvalLookup } from '../src/eval/evaluate';
import { effectiveAssumedValue } from '../src/model/types';
import type { Element, ValueElement } from '../src/model/types';
import { parseExpression } from '../src/parser/parser';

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

describe('applyAngleAwareMathFunction (角度単位radian/degreeを考慮した三角関数計算)', () => {
  it('sin/cos/tan: angleUnit未指定またはradianなら、引数をそのままラジアンとして扱う', () => {
    expect(applyAngleAwareMathFunction('sin', Math.PI / 2)).toBeCloseTo(1, 10);
    expect(applyAngleAwareMathFunction('sin', Math.PI / 2, 'radian')).toBeCloseTo(1, 10);
  });

  it('sin/cos/tan: angleUnitがdegreeの場合、引数を度からラジアンへ変換してから適用する', () => {
    expect(applyAngleAwareMathFunction('sin', 90, 'degree')).toBeCloseTo(1, 10);
    expect(applyAngleAwareMathFunction('cos', 180, 'degree')).toBeCloseTo(-1, 10);
  });

  it('asin/acos/atan: angleUnit未指定またはradianなら、戻り値をそのままラジアンとして返す', () => {
    expect(applyAngleAwareMathFunction('asin', 1)).toBeCloseTo(Math.PI / 2, 10);
    expect(applyAngleAwareMathFunction('atan', 1, 'radian')).toBeCloseTo(Math.PI / 4, 10);
  });

  it('asin/acos/atan: angleUnitがdegreeの場合、戻り値（ラジアン）を度へ変換して返す', () => {
    expect(applyAngleAwareMathFunction('asin', 1, 'degree')).toBeCloseTo(90, 10);
    expect(applyAngleAwareMathFunction('atan', 1, 'degree')).toBeCloseTo(45, 10);
  });

  it('sqrt/abs: angleUnitは無視され、通常どおり計算される', () => {
    expect(applyAngleAwareMathFunction('sqrt', 16, 'degree')).toBe(4);
    expect(applyAngleAwareMathFunction('abs', -5, 'degree')).toBe(5);
  });
});

describe('evaluateExpr call — angleUnitが登録済み関数要素経由で正しく適用される', () => {
  it('atan_degのように戻り値をdegreeとした関数を経由すると、度単位の値が返る', () => {
    const elements: Record<string, Element> = {
      atan_deg: {
        kind: 'function',
        name: 'atan_deg',
        componentId: '',
        mathFunction: 'atan',
        argType: 'INT32',
        argScale: 1,
        argRange: { min: -1000, max: 1000 },
        returnType: 'INT32',
        returnScale: 1,
        angleUnit: 'degree',
        returnUnit: 'degree'
      }
    };
    const lookup: EvalLookup = {
      get: (n) => elements[n],
      getExpression: () => {
        throw new Error('not formula');
      }
    };
    const ast = parseExpression('atan_deg(1)');
    expect(evaluateExpr(ast, lookup)).toBeCloseTo(45, 10);
  });
});
