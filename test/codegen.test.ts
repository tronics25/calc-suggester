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
    expect(result.statement).toBe('const int32_t result = (o_BmUp * x) / 10;');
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
    expect(result.statement).toBe('const int32_t result2 = (o_BmUp * 1000) / x;');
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
    // ガード変数はif/elseで後から代入するためconstを付与できない（プロジェクトの規約上
    // 三項演算子は使わない）。最終的な提案先の変数(result3)は単純代入のためconstを付与する。
    expect(result.statement).toContain('int32_t tmp1;');
    expect(result.statement).toContain('if (x != 0) {');
    expect(result.statement).toContain('tmp1 = (o_BmUp * 1000) / x;');
    expect(result.statement).toContain('} else {');
    expect(result.statement).toContain('tmp1 = 0;');
    expect(result.statement).toContain('const int32_t result3 = tmp1;');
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

  it('widens to a signed type (INT64) rather than a same-width unsigned type (UINT32) when overflow avoidance would otherwise pick unsigned (MISRA-C mixing avoidance)', () => {
    const model = new FakeModel([
      // 2,000,000,000 + 2,000,000,000 = 4,000,000,000 は INT32(最大約21.4億)には収まらないが、
      // UINT32(最大約42.9億)には収まってしまう。符号なしへは倒さず、より広い符号付き(INT64)を選ぶこと。
      value({ name: 'a', scale: 1, range: { min: 0, max: 2_000_000_000 }, dataType: 'INT32', assumedValue: 1000 }),
      value({ name: 'b', scale: 1, range: { min: 0, max: 2_000_000_000 }, dataType: 'INT32', assumedValue: 1000 }),
      formula({ name: 'sum', expression: 'a + b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('sum', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.resultType).toBe('INT64');
    expect(result.statement).toContain('int64_t');
    expect(result.statement).not.toContain('uint32_t');
    expect(result.statement).not.toContain('UINT32');
  });
});

describe('generateCode — precision-reduction fallback when full precision overflows all types', () => {
  it('falls back to a reduced-precision multiplication when the full-precision raw product overflows every type but the target-scale result would fit', () => {
    // a, bはどちらもscale=10^10、値域0~1000。完全精度で掛けると自然スケールは10^20になり、
    // 生の積（値域0~10^6を10^20倍）はUINT64(最大約1.8*10^19)にも収まらずオーバーフロー回避不可能になる。
    // しかし要求精度2桁(目的スケール100)での最終結果（0~10^8）はINT32に楽に収まるため、
    // フォールバック（右オペランドを先に目的スケール相当まで縮小してから掛ける）で救えるはず。
    const model = new FakeModel([
      value({ name: 'a', scale: 1e10, dataType: 'INT32', range: { min: 0, max: 1000 }, assumedValue: 3 }),
      value({ name: 'b', scale: 1e10, dataType: 'INT32', range: { min: 0, max: 1000 }, assumedValue: 4 }),
      formula({ name: 'result', expression: 'a * b', requiredPrecision: 2, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.overflowFallbackNote).toBeDefined();
    expect(result.overflowFallbackNote).toContain('精度を一部犠牲');
    expect(result.resultScale).toBe('100');
    // 仕様上の（実数の）計算結果はフォールバックの影響を受けない
    expect(result.previewValue).toBe(12); // 3 * 4
    // 固定小数点シミュレーション: 目的スケール100なので 12 * 100 = 1200 が正確に得られること
    // （右オペランドをスケール1、左オペランドをスケール100へ分担して縮小してから掛ける:
    //   3 * 100 = 300, 4 * 1 = 4, 300 * 4 = 1200）
    expect(result.fixedPointRawValue).toBe('1200');
  });

  it('does not use the fallback (and does not report overflowFallbackNote) for ordinary formulas that already fit', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 100, dataType: 'INT32', range: { min: 0, max: 100 } }),
      value({ name: 'b', scale: 100, dataType: 'INT32', range: { min: 0, max: 100 } }),
      formula({ name: 'result', expression: 'a * b', requiredPrecision: 2, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.overflowFallbackNote).toBeUndefined();
  });

  it('still reports blocked (no silent fallback) when even the target-scale result cannot fit any type', () => {
    // 値域・要求精度そのものが、どの型でも表現できないほど大きい、真に解決不可能なケース。
    const model = new FakeModel([
      value({ name: 'a', scale: 1, dataType: 'INT64', range: { min: 0, max: 1e15 }, assumedValue: 1 }),
      value({ name: 'b', scale: 1, dataType: 'INT64', range: { min: 0, max: 1e15 }, assumedValue: 1 }),
      formula({ name: 'result', expression: 'a * b', requiredPrecision: 0, preferredDataType: 'INT64' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('blocked');
    if (result.status !== 'blocked') return;
    expect(result.reason).toBe('plan-error');
    expect(result.message).toContain('オーバーフロー回避不可能');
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
    expect(result.statement).toBe('const int32_t sum = a + b;');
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

  it('collapses a redundant double cast instead of emitting e.g. (int64_t)(int32_t)(...) (user-reported readability issue)', () => {
    // xはINT64で登録されているが、要求精度から導かれるスケール変換のために内部でrescale()が
    // 一旦INT32へ絞り込み、その直後にhelloの希望データ型INT64へ再度キャストし直す、という流れが
    // 起こり得る。素直に実装すると (int64_t)(int32_t)(...) のような無意味な二重キャストが
    // コードへ残ってしまい、レビュー時に「このキャストの並びは正しいか」を余計に確認させる
    // 原因になっていた。1回のキャストへまとめられていることを確認する。
    const model = new FakeModel([
      value({ name: 'x', scale: 1000, dataType: 'INT64', range: { min: 0, max: 1000000000 }, assumedValue: 500000000 }),
      formula({ name: 'hello', expression: 'x', requiredPrecision: 0, preferredDataType: 'INT64' })
    ]);
    const result = generateCode('hello', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('const int64_t hello = (int64_t)(x / 1000LL);');
    expect(result.statement).not.toMatch(/\(int64_t\)\(int32_t\)/);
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
    // sqrt_i64 も値域を満たすため、複数案の1つとして提示されること
    expect(result.alternatives).toHaveLength(1);
    expect(result.alternatives?.[0].statement).toContain('sqrt_i64(');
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

describe('generateCode — multiple proposals when the function selection is ambiguous (複数案)', () => {
  function twoSqrtCandidatesModel() {
    return new FakeModel([
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 }, assumedValue: 16 }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argType: 'INT32', argRange: { min: 0, max: 1000 }, returnType: 'INT32', returnScale: 1 }),
      fn({ name: 'sqrt_i64', mathFunction: 'sqrt', argScale: 1000, argType: 'INT64', argRange: { min: 0, max: 1000 }, returnType: 'INT64', returnScale: 1000 }),
      formula({ name: 'root', expression: 'sqrt(x)', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
  }

  it('does not produce alternatives when only one registered function covers the required range', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 } }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argType: 'INT32', argRange: { min: 0, max: 1000 } }),
      formula({ name: 'root', expression: 'sqrt(x)', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('root', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.alternatives).toBeUndefined();
  });

  it('lists the label and code of the non-chosen candidate as an alternative', () => {
    const result = generateCode('root', twoSqrtCandidatesModel());
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('sqrt_i32(');
    expect(result.alternatives).toHaveLength(1);
    const alt = result.alternatives?.[0];
    expect(alt?.label).toContain('sqrt_i32');
    expect(alt?.label).toContain('sqrt_i64');
    expect(alt?.statement).toContain('sqrt_i64(');
    expect(alt?.forcedChoice).toEqual({ callSiteIndex: 0, functionName: 'sqrt_i64' });
  });

  it('reproduces the alternative statement exactly when re-invoked with its forcedChoice (used for live-input recompute)', () => {
    const model = twoSqrtCandidatesModel();
    const primary = generateCode('root', model);
    expect(primary.status).toBe('ok');
    if (primary.status !== 'ok') return;
    const alt = primary.alternatives?.[0];
    expect(alt).toBeDefined();
    if (!alt) return;

    const rebuilt = generateCode('root', model, { forcedChoice: alt.forcedChoice });
    expect(rebuilt.status).toBe('ok');
    if (rebuilt.status !== 'ok') return;
    expect(rebuilt.statement).toBe(alt.statement);
    expect(rebuilt.resultType).toBe(alt.resultType);
    // forcedChoiceを指定した再計算では、さらにその代替案の代替案は作らない
    expect(rebuilt.alternatives).toBeUndefined();
  });

  it('respects live input overrides for an alternative candidate\'s preview, same as the primary proposal', () => {
    const model = twoSqrtCandidatesModel();
    const primary = generateCode('root', model);
    expect(primary.status).toBe('ok');
    if (primary.status !== 'ok') return;
    const alt = primary.alternatives?.[0];
    expect(alt).toBeDefined();
    if (!alt) return;

    const rebuilt = generateCode('root', model, { overrides: { x: 25 }, forcedChoice: alt.forcedChoice });
    expect(rebuilt.status).toBe('ok');
    if (rebuilt.status !== 'ok') return;
    expect(rebuilt.previewValue).toBe(5); // sqrt(25)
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
    expect(result.statement).toBe('const int32_t sum2 = (a * 10) + b;');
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
    expect(result.statement).toBe('const int32_t prod = (a * b) * 1000;');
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
    expect(result.statement).toBe('const int32_t result = x + y;');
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
    expect(result.statement).toBe('const T_INT32 result = x + y;');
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
    expect(result.statement).toBe('const int64_t result = x + y;');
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

describe('generateCode — automatic unit-bridging convert insertion', () => {
  // テーブル参照方式のatanがdegreeで結果を返し、sinはradianの引数を要求する、という
  // ユーザー報告のシナリオ（sin(atan(x))）を再現する。
  const atanDeg = fn({
    name: 'atan_i32',
    mathFunction: 'atan',
    argType: 'INT32',
    argScale: 1,
    returnType: 'INT32',
    returnScale: 100,
    returnUnit: 'degree',
    angleUnit: 'degree'
  });
  const sinRad = fn({
    name: 'sin_i32',
    mathFunction: 'sin',
    argType: 'INT32',
    argScale: 1000,
    argUnit: 'radian',
    returnType: 'INT32',
    returnScale: 1000
  });
  const degToRad = fn({
    name: 'deg_to_rad',
    mathFunction: 'convert',
    argType: 'INT32',
    argScale: 100,
    argUnit: 'degree',
    returnType: 'INT32',
    returnScale: 1000,
    returnUnit: 'radian',
    conversionFactor: Math.PI / 180
  });

  it('inserts the registered convert function when a function\'s return unit differs from the consuming function\'s argument unit', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: -1000, max: 1000 } }),
      atanDeg,
      sinRad,
      degToRad,
      formula({ name: 'result', expression: 'sin(atan(x))', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('deg_to_rad(');
    expect(result.statement).toContain('atan_i32(');
    expect(result.statement).toContain('sin_i32(');
    // atanの結果がdeg_to_radへ、その結果がsin_i32へ渡る入れ子構造になっていること
    expect(result.statement).toMatch(/sin_i32\(.*deg_to_rad\(.*atan_i32\(.*x.*\).*\).*\)/s);
    expect(result.unitConversionsInserted).toHaveLength(1);
    expect(result.unitConversionsInserted[0]).toContain('atan_i32');
    expect(result.unitConversionsInserted[0]).toContain('sin_i32');
    expect(result.unitConversionsInserted[0]).toContain('deg_to_rad');
  });

  it('does not insert a conversion when the units already match', () => {
    const sinDeg = fn({
      name: 'sin_i32_deg',
      mathFunction: 'sin',
      argType: 'INT32',
      argScale: 100,
      argUnit: 'degree',
      angleUnit: 'degree',
      returnType: 'INT32',
      returnScale: 1000
    });
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: -1000, max: 1000 } }),
      atanDeg,
      sinDeg,
      degToRad,
      formula({ name: 'result', expression: 'sin(atan(x))', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).not.toContain('deg_to_rad(');
    expect(result.unitConversionsInserted).toHaveLength(0);
  });

  it('does not insert a conversion (and does not error) when no matching convert function is registered', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: -1000, max: 1000 } }),
      atanDeg,
      sinRad,
      // degToRad は登録しない
      formula({ name: 'result', expression: 'sin(atan(x))', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).not.toContain('deg_to_rad');
    expect(result.unitConversionsInserted).toHaveLength(0);
  });

  it('does not insert a conversion when the argument is not itself a function call', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: -1, max: 1 }, unit: 'degree' }),
      sinRad,
      degToRad,
      formula({ name: 'result', expression: 'sin(x)', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).not.toContain('deg_to_rad');
    expect(result.unitConversionsInserted).toHaveLength(0);
  });
});

describe('generateCode — angleUnit fixes the degree-labeled trig double-conversion bug (user-reported)', () => {
  // atan_i32 は returnUnit:'degree' かつ angleUnit:'degree' を持つ（戻り値が実際に度単位で
  // 計算されるようになる）。degToRadは度→ラジアン変換、sin_i32はラジアンの引数を取る。
  // angleUnit修正前は、atan_i32の戻り値が実際にはラジアンのまま度と誤ラベルされていたため、
  // deg_to_radでさらにラジアン変換されて二重変換となり、シミュレーション値が物理的に誤っていた。
  const atanDeg = fn({
    name: 'atan_i32',
    mathFunction: 'atan',
    argType: 'INT32',
    argScale: 1,
    returnType: 'INT32',
    returnScale: 100,
    returnUnit: 'degree',
    angleUnit: 'degree'
  });
  const sinRad = fn({
    name: 'sin_i32',
    mathFunction: 'sin',
    argType: 'INT32',
    argScale: 1000,
    argUnit: 'radian',
    returnType: 'INT32',
    returnScale: 1000
  });
  const degToRad = fn({
    name: 'deg_to_rad',
    mathFunction: 'convert',
    argType: 'INT32',
    argScale: 100,
    argUnit: 'degree',
    returnType: 'INT32',
    returnScale: 1000,
    returnUnit: 'radian',
    conversionFactor: Math.PI / 180
  });

  it('computes sin(atan(x)) correctly (no double conversion) once atan_i32 declares angleUnit: degree', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 1 }),
      atanDeg,
      sinRad,
      degToRad,
      formula({ name: 'result', expression: 'sin(atan(x))', requiredPrecision: 6, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const expected = Math.sin(Math.atan(1));
    expect(result.fixedPointPreviewValue).toBeCloseTo(expected, 2);
  });
});

describe('generateCode — fixed-point simulation preview (実行結果シミュレーション)', () => {
  it('shows a fixed-point result that truncates, differing from the exact real-number preview', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 7 }),
      value({ name: 'b', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 2 }),
      formula({ name: 'result', expression: 'a / b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // 仕様上の（実数の）計算結果は 3.5
    expect(result.previewValue).toBe(3.5);
    // 生成コードは整数除算のため、実際には 7/2 が切り捨てられて 3 になる
    expect(result.fixedPointRawValue).toBe('3');
    expect(result.fixedPointPreviewValue).toBe(3);
  });

  it('matches the real-number preview exactly when there is no truncation (evenly divisible)', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 8 }),
      value({ name: 'b', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 2 }),
      formula({ name: 'result', expression: 'a / b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.previewValue).toBe(4);
    expect(result.fixedPointRawValue).toBe('4');
    expect(result.fixedPointPreviewValue).toBe(4);
  });

  it('respects live input overrides for the fixed-point simulation, same as the real-number preview', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 7 }),
      value({ name: 'b', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 2 }),
      formula({ name: 'result', expression: 'a / b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model, { overrides: { a: 9 } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.previewValue).toBe(4.5);
    expect(result.fixedPointRawValue).toBe('4');
    expect(result.fixedPointPreviewValue).toBe(4);
  });

  it('reflects the zero-division guard fallback (0) in the fixed-point simulation when the denominator is actually zero', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 7 }),
      value({ name: 'b', scale: 1, range: { min: -10, max: 10 }, assumedValue: 0 }),
      formula({ name: 'result', expression: 'a / b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.hasZeroDivisionGuard).toBe(true);
    // 仕様上の（実数の）計算は 7/0 = Infinity のためプレビュー不能
    expect(result.previewValue).toBeUndefined();
    // 生成コードは if/else ガードにより、分母が実際に0のときはフォールバック値0を代入する。
    // シミュレーションはその分岐を正しく再現し、意味のある値(0)を返す。
    expect(result.fixedPointRawValue).toBe('0');
    expect(result.fixedPointPreviewValue).toBe(0);
  });

  it('reflects the taken branch (non-zero denominator) of a zero-division guard in the simulation', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 8 }),
      value({ name: 'b', scale: 1, range: { min: -10, max: 10 }, assumedValue: 2 }),
      formula({ name: 'result', expression: 'a / b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.hasZeroDivisionGuard).toBe(true);
    expect(result.previewValue).toBe(4);
    expect(result.fixedPointRawValue).toBe('4');
    expect(result.fixedPointPreviewValue).toBe(4);
  });

  it('simulates a leaf value being quantized to its scale before arithmetic (small rounding error)', () => {
    const model = new FakeModel([
      // 0.503 は scale=100 で 50.3 -> 丸めて 50（実際にCの変数へ格納される整数値）
      value({ name: 'a', scale: 100, range: { min: 0, max: 100 }, assumedValue: 0.503 }),
      formula({ name: 'result', expression: 'a', requiredPrecision: 2, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.previewValue).toBe(0.503);
    // 0.503 * 100 = 50.3 は四捨五入で 50 に量子化される -> 実際にCの変数へ格納される値は 50
    expect(result.fixedPointRawValue).toBe('50');
    // 実数換算（参考値）: 50 / スケール100 = 0.5
    expect(result.fixedPointPreviewValue).toBeCloseTo(0.5, 10);
  });

  it('simulates a function call by requantizing the real math result at the return scale', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 100 }, assumedValue: 4 }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argRange: { min: 0, max: 1000 }, argScale: 1, returnScale: 1000 }),
      formula({ name: 'result', expression: 'sqrt(x)', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.previewValue).toBe(2);
    expect(result.fixedPointRawValue).toBe('2000');
    expect(result.fixedPointPreviewValue).toBe(2);
  });

  it('propagates the fixed-point simulation through a chain of formula references', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 7 }),
      value({ name: 'b', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 2 }),
      formula({ name: 'ratio', expression: 'a / b', requiredPrecision: 0, preferredDataType: 'INT32' }),
      formula({ name: 'doubled', expression: 'ratio * 2', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('doubled', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // 実数ベース: ratio=3.5, doubled=7
    expect(result.previewValue).toBe(7);
    // 固定小数点: ratio は 7/2 が切り捨てられ 3 になり、doubled = 3*2 = 6
    expect(result.fixedPointRawValue).toBe('6');
    expect(result.fixedPointPreviewValue).toBe(6);
  });

  it('shows the raw stored integer (not the real-equivalent) when a formula is a pure scale-adjusting copy of a value (user-reported scenario)', () => {
    // ユーザー報告のシナリオ: hello の使用式は「world」のみ（world * 10000 ではない）。
    // worldは100倍値(scale=100)で、helloの要求精度からスケールが1000000になるため、
    // 生成コードには "world * 10000" という乗算が現れるが、これはスケール調整であって
    // 式そのものに書かれた乗算ではない。よって仕様上の計算結果(実数)はworldの実数値と同じ(50)。
    // 実行結果シミュレーションは、実際にhello変数へ格納される生の整数値
    // (50の実数値 -> world上ではscale100で5000 -> helloのscale1000000へ換算して5000*200=50,000,000)
    // を示すべきで、実数換算した50に丸めてしまってはいけない。
    const model = new FakeModel([
      value({ name: 'world', scale: 100, range: { min: 0, max: 1000000 }, assumedValue: 50 }),
      formula({ name: 'hello', expression: 'world', requiredPrecision: 6, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('hello', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('world * 10000');
    expect(result.previewValue).toBe(50);
    expect(result.fixedPointRawValue).toBe('50000000');
    expect(result.fixedPointPreviewValue).toBe(50);
  });
});

describe('generateCode — decompose option (長い式を項ごとに中間変数へ分解する提案)', () => {
  it('does not decompose by default (decompose omitted)', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: 0, max: 100 }, assumedValue: 3 }),
      value({ name: 'b', scale: 1, range: { min: 0, max: 100 }, assumedValue: 2 }),
      formula({ name: 'sum', expression: 'a + b', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('sum', model);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toBe('const int32_t sum = a + b;');
  });

  it("decomposes the user-reported example (a-b)^2+(a+b)^2-cos(c) into 3 intermediate variables", () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: 0, max: 100 }, assumedValue: 5 }),
      value({ name: 'b', scale: 1, range: { min: 0, max: 100 }, assumedValue: 3 }),
      value({ name: 'c', scale: 1, range: { min: 0, max: 10 }, assumedValue: 0 }),
      fn({ name: 'cos_i32', mathFunction: 'cos', argScale: 1, argRange: { min: -1000, max: 1000 }, returnScale: 1000 }),
      formula({ name: 'result', expression: '(a-b)^2+(a+b)^2-cos(c)', requiredPrecision: 3, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model, { decompose: true });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // 3つの中間変数（宣言・代入文）+ 最後の結合文、という形になっていること
    const lines = result.statement.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^const int32_t tmp1 = .*\(a - b\).*\(a - b\).*;$/); // (a-b)^2 -> (a-b)*(a-b)
    expect(lines[1]).toMatch(/^const int32_t tmp2 = .*\(a \+ b\).*\(a \+ b\).*;$/); // (a+b)^2
    expect(lines[2]).toMatch(/^const int32_t tmp3 = cos_i32\(c\);$/);
    // 最後の結合文は中間変数名だけを使って組み立てられ、符号(+, +, -)も保たれていること。
    // tmp1・tmp2はスケール1（a,bのスケール1由来）、tmp3はスケール1000（cos_i32のreturnScale）
    // のため、combining文の中でスケールを合わせる*1000が入る（FR-17a、分解の有無で変わらない）。
    // いずれも設定後に値が変わらないためconstを付与する。
    expect(lines[3]).toBe('const int32_t result = ((tmp1 + tmp2) * 1000) - tmp3;');
  });

  it('produces the exact same value/type/scale whether decomposed or not (pure code-shape change)', () => {
    const model = () =>
      new FakeModel([
        value({ name: 'a', scale: 1, range: { min: 0, max: 100 }, assumedValue: 5 }),
        value({ name: 'b', scale: 1, range: { min: 0, max: 100 }, assumedValue: 3 }),
        value({ name: 'c', scale: 1, range: { min: 0, max: 10 }, assumedValue: 0 }),
        fn({ name: 'cos_i32', mathFunction: 'cos', argScale: 1, argRange: { min: -1000, max: 1000 }, returnScale: 1000 }),
        formula({ name: 'result', expression: '(a-b)^2+(a+b)^2-cos(c)', requiredPrecision: 3, preferredDataType: 'INT32' })
      ]);
    const plain = generateCode('result', model());
    const decomposed = generateCode('result', model(), { decompose: true });
    expect(plain.status).toBe('ok');
    expect(decomposed.status).toBe('ok');
    if (plain.status !== 'ok' || decomposed.status !== 'ok') return;
    expect(decomposed.resultType).toBe(plain.resultType);
    expect(decomposed.resultScale).toBe(plain.resultScale);
    expect(decomposed.previewValue).toBe(plain.previewValue);
    expect(decomposed.fixedPointRawValue).toBe(plain.fixedPointRawValue);
    expect(decomposed.fixedPointPreviewValue).toBe(plain.fixedPointPreviewValue);
    // コードの見た目だけが変わっていること
    expect(decomposed.statement).not.toBe(plain.statement);
  });

  it('has no effect when the top level is not a +/- chain (nothing to decompose)', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, range: { min: 0, max: 100 }, assumedValue: 16 }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argRange: { min: 0, max: 1000 } }),
      formula({ name: 'root', expression: 'sqrt(x)', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const plain = generateCode('root', model, {});
    const decomposed = generateCode('root', model, { decompose: true });
    expect(plain.status).toBe('ok');
    expect(decomposed.status).toBe('ok');
    if (plain.status !== 'ok' || decomposed.status !== 'ok') return;
    expect(decomposed.statement).toBe(plain.statement);
  });

  it('places a zero-division guard occurring inside a term before that term\'s intermediate variable assignment', () => {
    const model = new FakeModel([
      value({ name: 'a', scale: 1, range: { min: -1000, max: 1000 }, assumedValue: 8 }),
      value({ name: 'b', scale: 1, range: { min: -10, max: 10 }, assumedValue: 2 }),
      value({ name: 'e', scale: 1, range: { min: 0, max: 100 }, assumedValue: 1 }),
      formula({ name: 'result', expression: '(a / b) + e', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('result', model, { decompose: true });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.hasZeroDivisionGuard).toBe(true);
    // ガード用の中間変数(tmp1)の宣言が、分解された項の中間変数(tmp2)より前に出ていること
    const guardIndex = result.statement.indexOf('tmp1');
    const termIndex = result.statement.indexOf('tmp2 =');
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(termIndex).toBeGreaterThan(guardIndex);
    expect(result.previewValue).toBe(5); // 8/2 + 1
  });

  it('applies decompose to alternatives (複数案) as well, when both are requested together', () => {
    const model = new FakeModel([
      value({ name: 'x', scale: 1, dataType: 'INT32', range: { min: 0, max: 100 }, assumedValue: 16 }),
      value({ name: 'e', scale: 1, range: { min: 0, max: 10 }, assumedValue: 1 }),
      fn({ name: 'sqrt_i32', mathFunction: 'sqrt', argScale: 1, argType: 'INT32', argRange: { min: 0, max: 1000 }, returnType: 'INT32', returnScale: 1 }),
      fn({ name: 'sqrt_i64', mathFunction: 'sqrt', argScale: 1000, argType: 'INT64', argRange: { min: 0, max: 1000 }, returnType: 'INT64', returnScale: 1000 }),
      formula({ name: 'root', expression: 'sqrt(x) + e', requiredPrecision: 0, preferredDataType: 'INT32' })
    ]);
    const result = generateCode('root', model, { decompose: true });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.statement).toContain('tmp1 = sqrt_i32(x)');
    expect(result.alternatives).toHaveLength(1);
    expect(result.alternatives?.[0].statement).toContain('sqrt_i64(');
    expect(result.alternatives?.[0].statement).toContain('tmp1 =');
  });
});
