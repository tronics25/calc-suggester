import { describe, expect, it } from 'vitest';
import { parseExpression } from '../src/parser/parser';
import { analyzeExpr, mergeUnregistered } from '../src/parser/analyze';
import { detectCycle } from '../src/model/validation';
import type { Element } from '../src/model/types';

const rpm: Element = {
  kind: 'value',
  name: 'rpm',
  componentId: '',
  range: { min: 0, max: 6000 },
  dataType: 'INT32',
  scale: 100,
  assumedValue: 3000
};

const sqrtI32: Element = {
  kind: 'function',
  name: 'sqrt_i32',
  componentId: '',
  mathFunction: 'sqrt',
  argType: 'INT32',
  argScale: 1,
  argRange: { min: 0, max: 1000000 },
  returnType: 'INT32',
  returnScale: 1,
  precision: 6
};

describe('analyzeExpr', () => {
  it('flags unregistered identifiers with value-or-formula hint', () => {
    const ast = parseExpression('unknownValue * 2');
    const result = analyzeExpr(ast, 'f', { get: () => undefined, hasFunctionKind: () => false });
    expect(result.unregistered).toEqual([
      { kind: 'unregistered', name: 'unknownValue', originHint: 'value-or-formula', referencedBy: ['f'] }
    ]);
  });

  it('flags unregistered function calls with function hint (FR-06a)', () => {
    const ast = parseExpression('sqrt(x)');
    const result = analyzeExpr(ast, 'f', { get: (n) => (n === 'x' ? rpm : undefined), hasFunctionKind: () => false });
    expect(result.unregistered).toEqual([
      { kind: 'unregistered', name: 'sqrt', originHint: 'function', referencedBy: ['f'] }
    ]);
    expect(result.referencedElementNames).toEqual(['x']);
  });

  it('resolves registered function calls', () => {
    const ast = parseExpression('sqrt_i32(rpm)');
    const lookup = {
      get: (n: string) => (n === 'rpm' ? rpm : n === 'sqrt_i32' ? sqrtI32 : undefined),
      hasFunctionKind: () => false
    };
    const result = analyzeExpr(ast, 'f', lookup);
    expect(result.referencedFunctionNames).toEqual(['sqrt_i32']);
    expect(result.referencedElementNames).toEqual(['rpm']);
    expect(result.unregistered).toEqual([]);
  });

  it('classifies formula references separately from value references', () => {
    const omega: Element = {
      kind: 'formula',
      name: 'omega',
      componentId: '',
      expression: 'rpm * 2 * PI / 60',
      requiredPrecision: 6,
      preferredDataType: 'INT32'
    };
    const ast = parseExpression('omega * 2');
    const lookup = { get: (n: string) => (n === 'omega' ? omega : undefined), hasFunctionKind: () => false };
    const result = analyzeExpr(ast, 'g', lookup);
    expect(result.referencedFormulaNames).toEqual(['omega']);
  });

  it('mergeUnregistered combines referencedBy and upgrades hint to function', () => {
    const a = [{ kind: 'unregistered' as const, name: 'foo', originHint: 'value-or-formula' as const, referencedBy: ['f1'] }];
    const b = [{ kind: 'unregistered' as const, name: 'foo', originHint: 'function' as const, referencedBy: ['f2'] }];
    const merged = mergeUnregistered([a, b]);
    expect(merged).toEqual([
      { kind: 'unregistered', name: 'foo', originHint: 'function', referencedBy: ['f1', 'f2'] }
    ]);
  });
});

describe('detectCycle', () => {
  it('finds no cycle in a DAG', () => {
    const graph = new Map([
      ['a', ['b']],
      ['b', ['c']],
      ['c', []]
    ]);
    expect(detectCycle(graph)).toBeUndefined();
  });

  it('detects a direct cycle a -> b -> a (FR-09)', () => {
    const graph = new Map([
      ['a', ['b']],
      ['b', ['a']]
    ]);
    expect(detectCycle(graph)).toEqual(['a', 'b', 'a']);
  });

  it('detects a self-referencing cycle', () => {
    const graph = new Map([['a', ['a']]]);
    expect(detectCycle(graph)).toEqual(['a', 'a']);
  });
});
