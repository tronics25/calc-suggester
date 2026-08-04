import { describe, expect, it } from 'vitest';
import { generateCode, type GenerateModel } from '../src/codegen/generate';
import type { Element, FormulaElement, FunctionElement, ProjectSettings, ValueElement } from '../src/model/types';
import { detectCycle } from '../src/model/validation';
import { parseExpression } from '../src/parser/parser';
import { analyzeExpr } from '../src/parser/analyze';

/** テスト用の軽量な GenerateModel 実装（ファイルシステムに依存しない） */
class FakeModel implements GenerateModel {
  constructor(
    private readonly elements: Element[],
    private readonly settings: ProjectSettings = {}
  ) {}

  getSettings(): ProjectSettings {
    return this.settings;
  }

  get(name: string): Element | undefined {
    return this.elements.find((e) => e.name === name);
  }

  hasFunctionKind(kind: FunctionElement['mathFunction']): boolean {
    return this.elements.some((e) => e.kind === 'function' && e.mathFunction === kind);
  }

  getAllElements(): Element[] {
    return this.elements;
  }

  getExpression(name: string): string {
    const el = this.get(name);
    if (!el || el.kind !== 'formula') throw new Error(`not formula: ${name}`);
    return el.expression;
  }

  detectFormulaCycle(): string[] | undefined {
    const graph = new Map<string, string[]>();
    for (const el of this.elements) {
      if (el.kind !== 'formula') continue;
      let ast;
      try {
        ast = parseExpression(el.expression);
      } catch {
        graph.set(el.name, []);
        continue;
      }
      graph.set(el.name, analyzeExpr(ast, el.name, this).referencedFormulaNames);
    }
    return detectCycle(graph);
  }
}

function value(overrides: Partial<ValueElement> & Pick<ValueElement, 'name'>): ValueElement {
  return {
    kind: 'value',
    componentId: '',
    unit: undefined,
    range: { min: 0, max: 100 },
    dataType: 'INT32',
    scale: 100,
    assumedValue: 10,
    ...overrides
  };
}

function formula(overrides: Partial<FormulaElement> & Pick<FormulaElement, 'name' | 'expression'>): FormulaElement {
  return {
    kind: 'formula',
    componentId: '',
    requiredPrecision: 3,
    preferredDataType: 'INT32',
    ...overrides
  };
}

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

describe('generateCode — FR-17a worked examples from the spec', () => {
  it('multiplication: reduces excess precision down to the target scale (o_BmUp * x / 10)', () => {
    const model = new FakeModel([
      value({ name: 'o_BmUp', scale: 100, range: { min: 0, max: 100 } }),
      value({ name: 'x', scale: 100, range: { min: 0, max: 100 } }),
      formula({ name: 'result', expression: 'o_BmUp * x', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('int32_t result = (o_BmUp * x) / 10;');
    expect(result.resultScale).toBe('1000');
  });

  it('division: pre-multiplies before dividing to reach the target scale (o_BmUp * 1000 / x)', () => {
    const model = new FakeModel([
      value({ name: 'o_BmUp', scale: 100, range: { min: 0, max: 100 } }),
      value({ name: 'x', scale: 100, range: { min: 1, max: 100 } }),
      formula({ name: 'result2', expression: 'o_BmUp / x', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result2', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('int32_t result2 = (o_BmUp * 1000) / x;');
    expect(result.resultScale).toBe('1000');
  });

  it('guards a division whose denominator range straddles zero with an if/else instead of blocking', () => {
    const model = new FakeModel([
      value({ name: 'o_BmUp', scale: 100, range: { min: 0, max: 100 } }),
      value({ name: 'x', scale: 100, range: { min: -10, max: 100 } }),
      formula({ name: 'result3', expression: 'o_BmUp / x', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result3', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.hasZeroDivisionGuard).toBe(true);
    expect(result.statement).toContain('int32_t tmp1;');
    expect(result.statement).toContain('if (x != 0) {');
    expect(result.statement).toContain('tmp1 = (o_BmUp * 1000) / x;');
    expect(result.statement).toContain('} else {');
    expect(result.statement).toContain('tmp1 = 0;');
    expect(result.statement).toContain('int32_t result3 = tmp1;');
  });

  it('does not set hasZeroDivisionGuard when the denominator range cannot include zero', () => {
    const model = new FakeModel([
      value({ name: 'o_BmUp', scale: 100, range: { min: 0, max: 100 } }),
      value({ name: 'x', scale: 100, range: { min: 1, max: 100 } }),
      formula({ name: 'result4', expression: 'o_BmUp / x', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result4', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.hasZeroDivisionGuard).toBe(false);
    expect(result.statement).not.toContain('if (');
  });

  it('avoids colliding with an existing element named tmp1 when naming the guard temp variable', () => {
    const model = new FakeModel([
      value({ name: 'tmp1', scale: 1, range: { min: 0, max: 10 } }),
      value({ name: 'o_BmUp', scale: 100, range: { min: 0, max: 100 } }),
      value({ name: 'x', scale: 100, range: { min: -10, max: 100 } }),
      formula({ name: 'result5', expression: 'o_BmUp / x', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result5', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('tmp2');
    expect(result.statement).not.toMatch(/\btmp1\b\s*=/);
  });
});

describe('generateCode — chain evaluation and references (FR-08, FR-19)', () => {
  it('does not block generation when a referenced formula has not been proposed yet; it estimates the scale/type on the fly and warns instead', () => {
    const model = new FakeModel([
      value({ name: 'rpm', scale: 100, range: { min: 0, max: 6000 }, assumedValue: 3000 }),
      formula({ name: 'omega', expression: 'rpm * 2 * PI / 60' }),
      formula({ name: 'doubled', expression: 'omega * 2' })
    ]);
    const result = generateCode('doubled', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.unproposedReferences).toEqual(['omega']);
    expect(result.statement).toContain('doubled');
    expect(result.statement).toContain('omega');
    expect(result.previewValue).toBeCloseTo(((3000 * 2 * Math.PI) / 60) * 2, 6);
  });

  it('records transitively unproposed references (a grandchild formula that has also not been proposed)', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 100 }, assumedValue: 10 }),
      formula({ name: 'inner', expression: 'x * 2' }),
      formula({ name: 'middle', expression: 'inner + 1' }),
      formula({ name: 'outer', expression: 'middle * 2' })
    ]);
    const result = generateCode('outer', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect([...result.unproposedReferences].sort()).toEqual(['inner', 'middle']);
  });

  it('propagates an error from a not-yet-proposed referenced formula that itself is broken', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 100 }, assumedValue: 10 }),
      // omega references an unregistered identifier; it has never been proposed
      formula({ name: 'omega', expression: 'x * unknownThing' }),
      formula({ name: 'doubled', expression: 'omega * 2' })
    ]);
    const result = generateCode('doubled', model);
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    // 'doubled' 自身の直接の識別子(omega)は登録済みなので reason は 'unregistered' ではなく、
    // 参照先(omega)を計画した際に送出される plan-error として伝播する
    expect(result.reason).toBe('plan-error');
    expect(result.message).toContain('unknownThing');
  });

  it('succeeds once the referenced formula carries a generationState', () => {
    const model = new FakeModel([
      value({ name: 'rpm', scale: 100, range: { min: 0, max: 6000 }, assumedValue: 3000 }),
      formula({
        name: 'omega',
        expression: 'rpm * 2 * PI / 60',
        requiredPrecision: 3,
        preferredDataType: 'INT32',
        generationState: { status: 'inserted', resultScale: '1000', resultType: 'INT32' }
      }),
      formula({ name: 'doubled', expression: 'omega * 2', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('doubled', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('doubled');
    expect(result.previewValue).toBeCloseTo(((3000 * 2 * Math.PI) / 60) * 2, 6);
  });
});

describe('generateCode — unregistered elements and circular references', () => {
  it('blocks generation when unregistered elements remain (FR-21)', () => {
    const model = new FakeModel([formula({ name: 'f', expression: 'unknownValue * 2' })]);
    const result = generateCode('f', model);
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.reason).toBe('unregistered');
    expect(result.unregistered?.[0]?.name).toBe('unknownValue');
  });

  it('blocks generation when the formula participates in a circular reference (FR-09)', () => {
    const model = new FakeModel([
      formula({ name: 'a', expression: 'b + 1' }),
      formula({ name: 'b', expression: 'a + 1' })
    ]);
    const result = generateCode('a', model);
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.reason).toBe('cycle');
  });
});

describe('generateCode — overflow avoidance and type widening (FR-18, FR-18a)', () => {
  it('widens beyond the preferred data type when required and reports the diff', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: 0, max: 2_000_000_000 }, dataType: 'INT32', assumedValue: 1000 }),
      value({ name: 'b', scale: 1, range: { min: 0, max: 2_000_000_000 }, dataType: 'INT32', assumedValue: 1000 }),
      formula({ name: 'big', expression: 'a * b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('big', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.resultType).toBe('INT64');
    expect(result.typeDiff).toEqual({ preferred: 'INT32', actual: 'INT64' });
    expect(result.statement).toContain('int64_t big');
  });
});

describe('generateCode — explicit casts only where actually needed (FR-18b/c/d)', () => {
  it('does not add redundant casts when operand types and scales already match', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 100, dataType: 'INT32', range: { min: 0, max: 10 } }),
      value({ name: 'b', scale: 100, dataType: 'INT32', range: { min: 0, max: 10 } }),
      formula({ name: 'sum', expression: 'a + b', requiredPrecision: 2, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('sum', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('int32_t sum = a + b;');
  });

  it('adds an explicit cast when combining differently-typed operands', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, dataType: 'INT16', range: { min: 0, max: 100 } }),
      value({ name: 'b', scale: 1, dataType: 'INT64', range: { min: 0, max: 100 } }),
      formula({ name: 'mixed', expression: 'a + b', requiredPrecision: 0, preferredDataType: 'INT64' })
    ]);
    const result = generateCode('mixed', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('(int64_t)a');
    expect(result.statement).not.toContain('(int64_t)b');
  });
});

describe('generateCode — function selection (FR-05, FR-16)', () => {
  it('selects the registered function whose argument scale matches without extra rescaling', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 } }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argType: 'INT32', argRange: { min: 0, max: 1000 }, returnType: 'INT32', returnScale: 1 }),
      fn({ name: 'sqrt_i64', mathFunction: 'sqrt', argScale: 1000, argType: 'INT64', argRange: { min: 0, max: 1000 }, returnType: 'INT64', returnScale: 1000 }),
      formula({ name: 'root', expression: 'sqrt(x)', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('root', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('sqrt_i32(x)');
  });

  it('reports that no matching function exists when the value range is out of bounds for all candidates', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: 0, max: 5000 } }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argType: 'INT32', argRange: { min: 0, max: 1000 } }),
      formula({ name: 'root', expression: 'sqrt(x)', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('root', model);
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.reason).toBe('plan-error');
    expect(result.message).toContain('適合する登録済み関数要素');
  });
});

describe('generateCode — abs, x^0.5, and convert (new math function kinds)', () => {
  it('generates a call to a registered abs function for |x|', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: -100, max: 100 }, assumedValue: -30 }),
      fn({ name: 'abs_i32', mathFunction: 'abs', argScale: 1, argType: 'INT32', argRange: { min: -100, max: 100 }, returnType: 'INT32', returnScale: 1 }),
      formula({ name: 'mag', expression: '|x|', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('mag', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('abs_i32(x)');
    expect(result.previewValue).toBeCloseTo(30, 10);
  });

  it('x^0.5 resolves through the same registered sqrt function as sqrt(x)', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 }, assumedValue: 16 }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argType: 'INT32', argRange: { min: 0, max: 1000 }, returnType: 'INT32', returnScale: 1 }),
      formula({ name: 'root', expression: 'x^0.5', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('root', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('sqrt_i32(x)');
    expect(result.previewValue).toBeCloseTo(4, 10);
  });

  it('applies a registered convert function\'s conversionFactor in the preview (unit conversion, direct name call only)', () => {
    const model = new FakeModel([
      value({ name: 'deg', scale: 1, dataType: 'INT32', range: { min: 0, max: 360 }, assumedValue: 180 }),
      fn({
        name: 'deg2rad_i32',
        mathFunction: 'convert',
        argScale: 1,
        argType: 'INT32',
        argRange: { min: 0, max: 360 },
        returnType: 'INT32',
        returnScale: 1,
        conversionFactor: Math.PI / 180
      }),
      formula({ name: 'rad', expression: 'deg2rad_i32(deg)', requiredPrecision: 6, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('rad', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('deg2rad_i32(deg)');
    expect(result.previewValue).toBeCloseTo(Math.PI, 6); // 180deg -> pi rad
  });
});

describe('generateCode — ^ is exponentiation, not bitwise XOR (user-reported issue)', () => {
  it('expands x^2 to x*x in the generated C code', () => {
    const model = new FakeModel([
      value({ name: 'BmfLen', scale: 1, dataType: 'INT32', range: { min: 0, max: 1000 } }),
      value({ name: 'BmcLen', scale: 1, dataType: 'INT32', range: { min: 0, max: 1000 } }),
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 } }),
      value({ name: 'angVel', scale: 1, dataType: 'INT32', range: { min: 1, max: 1000 } }),
      formula({
        name: 'o_BmUp',
        expression: '(BmfLen+x^2+BmcLen)/angVel',
        requiredPrecision: 6,
        preferredDataType: 'INT32'
      })
    ]);
    const result = generateCode('o_BmUp', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // x^2 は x*x に展開され、C言語のビットXOR(^)は使われない
    expect(result.statement).toContain('x * x');
    expect(result.statement).not.toContain('^');
  });
});

describe('generateCode — additional scale-handling scenarios', () => {
  it('aligns differently-scaled operands in addition by scaling up the smaller side', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 10, dataType: 'INT32', range: { min: 0, max: 100 } }),
      value({ name: 'b', scale: 100, dataType: 'INT32', range: { min: 0, max: 100 } }),
      formula({ name: 'sum2', expression: 'a + b', requiredPrecision: 2, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('sum2', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // a はスケール10なので、共通スケール100に合わせるため *10 の調整が入る
    expect(result.statement).toBe('int32_t sum2 = (a * 10) + b;');
  });

  it('reproduces the doc example omega = rpm * 2 * PI / 60 end to end', () => {
    const model = new FakeModel([
      value({ name: 'rpm', scale: 100, dataType: 'INT32', range: { min: 0, max: 6000 }, assumedValue: 3000 }),
      formula({ name: 'omega', expression: 'rpm * 2 * PI / 60', requiredPrecision: 6, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('omega', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.previewValue).toBeCloseTo((3000 * 2 * Math.PI) / 60, 6);
    expect(result.resultScale).toBe('1000000');
  });

  it('scales a multiplication up to the target when its natural scale is smaller (root normalization)', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 } }),
      value({ name: 'b', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 } }),
      formula({ name: 'prod', expression: 'a * b', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('prod', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // natural scale = 1*1 = 1 < target 1000 なので、ルートで *1000 に引き上げられる
    expect(result.statement).toBe('int32_t prod = (a * b) * 1000;');
    expect(result.resultScale).toBe('1000');
  });
});

describe('generateCode — preview NaN/Infinity detection (user-reported issue)', () => {
  it('reports a clear message instead of a literal "NaN" when the preview lands outside the real math domain', () => {
    // asinの数学的な定義域は[-1,1]だが、関数要素の登録内容(argRange)自体は本ツールでは
    // 検証しないため、ユーザーが範囲を誤って登録すると、コード生成は通ってもプレビュー計算は
    // 定義域外になりうる（8章の前提: 入力自体の誤りは検出できない）。
    const model = new FakeModel([
      value({ name: 'x', range: { min: 0, max: 100 }, assumedValue: 50, scale: 1 }),
      fn({ name: 'asin_i32', mathFunction: 'asin', argRange: { min: 0, max: 100 }, argScale: 1, returnScale: 1 }),
      formula({ name: 'theta', expression: 'asin(x)', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('theta', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.previewValue).toBeUndefined();
    expect(result.previewError).toMatch(/NaN/);
  });

  it('lists the leaf value inputs (with unit/range/current value) for live parameter entry', () => {
    const model = new FakeModel([
      value({ name: 'x', range: { min: 0, max: 10 }, assumedValue: 3, unit: 'mm' }),
      value({ name: 'y', range: { min: 0, max: 10 }, assumedValue: undefined }),
      formula({ name: 'sum', expression: 'x + y', requiredPrecision: 2, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('sum', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const byName = Object.fromEntries(result.inputs.map((i) => [i.name, i]));
    expect(byName.x).toEqual({ name: 'x', unit: 'mm', range: { min: 0, max: 10 }, value: 3 });
    expect(byName.y).toEqual({ name: 'y', unit: undefined, range: { min: 0, max: 10 }, value: 5 });
  });
});

describe('generateCode — configurable C type names (project settings)', () => {
  it('uses the default stdint.h names when no override is configured', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 100, range: { min: 0, max: 100 } }),
      value({ name: 'y', scale: 100, range: { min: 0, max: 100 } }),
      formula({ name: 'result', expression: 'x + y', requiredPrecision: 2, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('int32_t result = x + y;');
  });

  it('substitutes project-configured type names (e.g. T_INT32) into the generated statement', () => {
    const model = new FakeModel(
      [
        value({ name: 'x', scale: 100, range: { min: 0, max: 100 } }),
        value({ name: 'y', scale: 100, range: { min: 0, max: 100 } }),
        formula({ name: 'result', expression: 'x + y', requiredPrecision: 2, preferredDataType: 'INT32' })
      ],
      { typeNames: { INT32: 'T_INT32' } }
    );
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('T_INT32 result = x + y;');
  });

  it('substitutes the configured type name inside zero-division guard statements too', () => {
    const model = new FakeModel(
      [
        value({ name: 'x', scale: 1, range: { min: 0, max: 100 } }),
        value({ name: 'y', scale: 1, range: { min: -10, max: 10 } }),
        formula({ name: 'result', expression: 'x / y', requiredPrecision: 2, preferredDataType: 'INT32' })
      ],
      { typeNames: { INT32: 'T_INT32' } }
    );
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.hasZeroDivisionGuard).toBe(true);
    expect(result.statement).toContain('T_INT32 tmp1;');
    expect(result.statement).not.toContain('int32_t');
  });

  it('only overrides the specific type configured, leaving others at their default name', () => {
    const model = new FakeModel(
      [
        value({ name: 'x', scale: 100, range: { min: 0, max: 100 }, dataType: 'INT64' }),
        value({ name: 'y', scale: 100, range: { min: 0, max: 100 }, dataType: 'INT64' }),
        formula({ name: 'result', expression: 'x + y', requiredPrecision: 2, preferredDataType: 'INT64' })
      ],
      { typeNames: { INT32: 'T_INT32' } }
    );
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('int64_t result = x + y;');
  });
});

describe('generateCode — code blocks with Public/Private visibility (no nesting)', () => {
  it('lets a formula at the component root reference a value at the root (no blocks involved)', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 } }),
      formula({ name: 'result', expression: 'x + 1', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
  });

  it('lets a formula inside a block (Private) reference a value at the component root', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 } }),
      formula({
        name: 'result',
        expression: 'x + 1',
        requiredPrecision: 0,
        preferredDataType: 'INT32',
        blockName: 'blockA',
        visibility: 'private'
      })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
  });

  it('lets a formula at the component root reference a Public value inside a block', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 }, blockName: 'blockA', visibility: 'public' }),
      formula({ name: 'result', expression: 'x + 1', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
  });

  it('lets a formula in one block reference a Public value in a different block', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 }, blockName: 'blockA', visibility: 'public' }),
      formula({
        name: 'result',
        expression: 'x + 1',
        requiredPrecision: 0,
        preferredDataType: 'INT32',
        blockName: 'blockB',
        visibility: 'private'
      })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
  });

  it('lets a formula in a block reference a Private value in that same block', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 }, blockName: 'blockA', visibility: 'private' }),
      formula({
        name: 'result',
        expression: 'x + 1',
        requiredPrecision: 0,
        preferredDataType: 'INT32',
        blockName: 'blockA',
        visibility: 'public'
      })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
  });

  it('blocks a formula at the component root from referencing a Private value inside a block', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 }, blockName: 'blockA', visibility: 'private' }),
      formula({ name: 'result', expression: 'x + 1', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.reason).toBe('scope-violation');
    expect(result.scopeViolations?.[0].name).toBe('x');
  });

  it('blocks a formula in one block from referencing a Private value in a different (sibling) block', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 }, blockName: 'blockA', visibility: 'private' }),
      formula({
        name: 'result',
        expression: 'x + 1',
        requiredPrecision: 0,
        preferredDataType: 'INT32',
        blockName: 'blockB',
        visibility: 'private'
      })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.reason).toBe('scope-violation');
  });

  it('excludes an out-of-scope (Private, different block) function element from automatic selection for a generic math call', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 } }),
      fn({
        name: 'sqrt_hidden',
        mathFunction: 'sqrt',
        argRange: { min: 0, max: 10 },
        argScale: 1,
        returnScale: 1,
        blockName: 'blockA',
        visibility: 'private'
      }),
      formula({ name: 'result', expression: 'sqrt(x)', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    // ブロックのPrivate区画の関数は候補から除外されるため、候補なしとしてプラン段階でエラーになる
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.reason).toBe('plan-error');
  });

  it('includes a Public function element from a block in automatic selection for a generic math call', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 10 } }),
      fn({
        name: 'sqrt_shown',
        mathFunction: 'sqrt',
        argRange: { min: 0, max: 10 },
        argScale: 1,
        returnScale: 1,
        blockName: 'blockA',
        visibility: 'public'
      }),
      formula({ name: 'result', expression: 'sqrt(x)', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
  });
});
