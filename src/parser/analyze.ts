import type { Expr } from './ast';
import type { Element, MathFunctionKind, UnregisteredElement } from '../model/types';
import { MATH_FUNCTION_ALIASES } from '../model/types';

export interface ElementLookup {
  get(name: string): Element | undefined;
  /** 指定した数学関数種別(sin/sqrt等)に対応する「関数」要素が、名前に関わらず1つでも登録済みか。FR-06a/FR-16 */
  hasFunctionKind(kind: MathFunctionKind): boolean;
}

export interface AnalyzeResult {
  /** 数式中で参照され、登録済み（値/式）と判定された要素名 */
  referencedElementNames: string[];
  /** 上記のうち種別が「式」であるもの（式の依存関係グラフ・連鎖評価に使う） */
  referencedFormulaNames: string[];
  /** 数式中の関数呼び出しで、登録済み「関数」要素と判定されたもの */
  referencedFunctionNames: string[];
  /** 未登録要素（値/式/関数のいずれか未確定）。FR-06/06a */
  unregistered: UnregisteredElement[];
}

/**
 * 式ASTを走査し、参照している識別子・関数呼び出しを登録済み要素と突き合わせる。
 * 一致しないものは「未登録要素」として収集する（FR-06, FR-06a, FR-06b）。
 */
export function analyzeExpr(expr: Expr, formulaName: string, lookup: ElementLookup): AnalyzeResult {
  const referencedElementNames = new Set<string>();
  const referencedFormulaNames = new Set<string>();
  const referencedFunctionNames = new Set<string>();
  const unregisteredMap = new Map<string, UnregisteredElement>();

  function addUnregistered(name: string, originHint: UnregisteredElement['originHint']): void {
    const existing = unregisteredMap.get(name);
    if (existing) {
      if (!existing.referencedBy.includes(formulaName)) existing.referencedBy.push(formulaName);
      if (originHint === 'function') existing.originHint = 'function';
    } else {
      unregisteredMap.set(name, { kind: 'unregistered', name, originHint, referencedBy: [formulaName] });
    }
  }

  function visit(node: Expr): void {
    switch (node.type) {
      case 'num':
      case 'const':
        return;
      case 'ident': {
        const el = lookup.get(node.name);
        if (!el || el.kind === 'function') {
          // 関数要素を識別子（呼び出しでなく）として参照するのは想定外の使い方のため未登録扱いにする
          addUnregistered(node.name, 'value-or-formula');
          return;
        }
        referencedElementNames.add(node.name);
        if (el.kind === 'formula') referencedFormulaNames.add(node.name);
        return;
      }
      case 'unary':
        visit(node.expr);
        return;
      case 'binary':
        visit(node.left);
        visit(node.right);
        return;
      case 'call': {
        // 呼び出し名がそのまま登録済み「関数」要素名と一致する場合（直接指定）
        const direct = lookup.get(node.name);
        if (direct && direct.kind === 'function') {
          referencedFunctionNames.add(node.name);
        } else {
          // 標準的な数学関数の記法（sin, sqrt等）として認識でき、かつ対応する関数要素が
          // （名前に関わらず）1つでも登録されていれば解決済みとする。具体的な候補の選定は
          // コード生成時の関数選定（FR-16）で行う。FR-06a
          const mathKind = MATH_FUNCTION_ALIASES[node.name];
          if (mathKind && lookup.hasFunctionKind(mathKind)) {
            referencedFunctionNames.add(node.name);
          } else {
            addUnregistered(node.name, 'function');
          }
        }
        for (const a of node.args) visit(a);
        return;
      }
    }
  }

  visit(expr);

  return {
    referencedElementNames: [...referencedElementNames],
    referencedFormulaNames: [...referencedFormulaNames],
    referencedFunctionNames: [...referencedFunctionNames],
    unregistered: [...unregisteredMap.values()]
  };
}

/** 複数の式の analyzeExpr 結果から、未登録要素を名前単位でマージする。 */
export function mergeUnregistered(results: UnregisteredElement[][]): UnregisteredElement[] {
  const merged = new Map<string, UnregisteredElement>();
  for (const list of results) {
    for (const u of list) {
      const existing = merged.get(u.name);
      if (!existing) {
        merged.set(u.name, { ...u, referencedBy: [...u.referencedBy] });
        continue;
      }
      for (const ref of u.referencedBy) {
        if (!existing.referencedBy.includes(ref)) existing.referencedBy.push(ref);
      }
      if (u.originHint === 'function') existing.originHint = 'function';
    }
  }
  return [...merged.values()];
}
