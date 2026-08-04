import { describe, expect, it } from 'vitest';
import { parseExpression, ParseError } from '../src/parser/parser';
import { evaluateExpr, type EvalLookup } from '../src/eval/evaluate';
import type { Element } from '../src/model/types';

function lookupOf(elements: Record<string, Element>): EvalLookup {
  return {
    get: (name) => elements[name],
    getExpression: (name) => {
      const el = elements[name];
      if (!el || el.kind !== 'formula') throw new Error(`not a formula: ${name}`);
      return el.expression;
    }
  };
}

describe('parseExpression', () => {
  it('parses arithmetic with standard precedence', () => {
    const ast = parseExpression('1 + 2 * 3');
    const result = evaluateExpr(ast, lookupOf({}));
    expect(result).toBe(7);
  });

  it('parses parentheses', () => {
    const ast = parseExpression('(1 + 2) * 3');
    expect(evaluateExpr(ast, lookupOf({}))).toBe(9);
  });

  it('parses unary minus', () => {
    const ast = parseExpression('-3 + 5');
    expect(evaluateExpr(ast, lookupOf({}))).toBe(2);
  });

  it('parses bitwise operators with correct precedence', () => {
    // | has lower precedence than &
    const ast = parseExpression('1 | 2 & 3');
    expect(evaluateExpr(ast, lookupOf({}))).toBe(1 | (2 & 3));
  });

  describe('^ as exponentiation (matches the spec\'s own example: sqrt(x^2 + y^2))', () => {
    it('treats x^2 as x*x, not bitwise XOR', () => {
      const ast = parseExpression('3^2');
      expect(evaluateExpr(ast, lookupOf({}))).toBe(9);
      // ビットXORなら 3^2 === 1 になってしまうため、明確に区別できていることを確認する
      expect(evaluateExpr(ast, lookupOf({}))).not.toBe(3 ^ 2);
    });

    it('expands x^3 to x*x*x', () => {
      const ast = parseExpression('2^3');
      expect(evaluateExpr(ast, lookupOf({}))).toBe(8);
    });

    it('treats x^0 as 1', () => {
      const ast = parseExpression('5^0');
      expect(evaluateExpr(ast, lookupOf({}))).toBe(1);
    });

    it('binds tighter than unary minus, so -x^2 is -(x^2)', () => {
      const ast = parseExpression('-3^2');
      expect(evaluateExpr(ast, lookupOf({}))).toBe(-9);
    });

    it('binds tighter than multiplication, so x^2*3 is (x^2)*3', () => {
      const ast = parseExpression('2^2 * 3');
      expect(evaluateExpr(ast, lookupOf({}))).toBe(12);
    });

    it('rejects non-integer exponents with a clear error', () => {
      expect(() => parseExpression('x^2.5')).toThrow(/べき乗/);
    });

    it('rejects a negative exponent (only a bare primary is accepted after ^)', () => {
      // 指数部は parsePrimary（数値リテラル等）のみを受け付けるため、単項マイナスはここでは構文エラーになる
      expect(() => parseExpression('x^-1')).toThrow(ParseError);
    });

    it('reproduces the spec example sqrt(x^2 + y^2)', () => {
      const ast = parseExpression('sqrt(x^2 + y^2)');
      const result = evaluateExpr(
        ast,
        lookupOf({
          x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 10 }, dataType: 'INT32', scale: 100, assumedValue: 3 },
          y: { kind: 'value', name: 'y', componentId: '', range: { min: 0, max: 10 }, dataType: 'INT32', scale: 100, assumedValue: 4 }
        })
      );
      expect(result).toBeCloseTo(5, 10);
    });

    it('treats x^0.5 as sqrt(x), automatically', () => {
      const ast = parseExpression('16^0.5');
      expect(ast).toEqual({ type: 'call', name: 'sqrt', args: [{ type: 'num', value: 16, pos: 0 }], pos: 2 });
      expect(evaluateExpr(ast, lookupOf({}))).toBe(4);
    });

    it('rejects other non-integer, non-0.5 exponents with a clear error', () => {
      expect(() => parseExpression('x^1.5')).toThrow(/べき乗/);
    });
  });

  describe('|x| absolute value notation', () => {
    it('parses |x| as abs(x)', () => {
      const ast = parseExpression('|-5|');
      expect(evaluateExpr(ast, lookupOf({}))).toBe(5);
    });

    it('supports a compound expression inside the bars', () => {
      const ast = parseExpression('|x - y|');
      const result = evaluateExpr(
        ast,
        lookupOf({
          x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 10 }, dataType: 'INT32', scale: 1, assumedValue: 3 },
          y: { kind: 'value', name: 'y', componentId: '', range: { min: 0, max: 10 }, dataType: 'INT32', scale: 1, assumedValue: 10 }
        })
      );
      expect(result).toBe(7); // |3 - 10| = 7
    });

    it('does not interfere with ordinary bitwise OR elsewhere in the expression', () => {
      const ast = parseExpression('(1 | 2) + |-3|');
      expect(evaluateExpr(ast, lookupOf({}))).toBe((1 | 2) + 3);
    });
  });

  it('parses shift operators', () => {
    const ast = parseExpression('1 << 3');
    expect(evaluateExpr(ast, lookupOf({}))).toBe(8);
  });

  it('parses function calls', () => {
    const ast = parseExpression('sqrt(x * x + y * y)');
    const result = evaluateExpr(
      ast,
      lookupOf({
        x: { kind: 'value', name: 'x', componentId: '', range: { min: 0, max: 10 }, dataType: 'INT32', scale: 100, assumedValue: 3 },
        y: { kind: 'value', name: 'y', componentId: '', range: { min: 0, max: 10 }, dataType: 'INT32', scale: 100, assumedValue: 4 }
      })
    );
    expect(result).toBeCloseTo(5, 10);
  });

  it('parses the PI constant', () => {
    const ast = parseExpression('2 * PI');
    expect(evaluateExpr(ast, lookupOf({}))).toBeCloseTo(2 * Math.PI, 10);
  });

  it('resolves referenced value elements via assumedValue', () => {
    const ast = parseExpression('rpm * 2 * PI / 60');
    const result = evaluateExpr(
      ast,
      lookupOf({
        rpm: {
          kind: 'value',
          name: 'rpm',
          componentId: '',
          unit: 'rpm',
          range: { min: 0, max: 6000 },
          dataType: 'INT32',
          scale: 100,
          assumedValue: 3000
        }
      })
    );
    expect(result).toBeCloseTo((3000 * 2 * Math.PI) / 60, 10);
  });
});
