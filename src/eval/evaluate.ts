import type { Expr } from '../parser/ast';
import { parseExpression } from '../parser/parser';
import type { Element, MathFunctionKind } from '../model/types';
import { MATH_FUNCTION_ALIASES, effectiveAssumedValue } from '../model/types';

export class EvalError extends Error {}

export interface EvalLookup {
  get(name: string): Element | undefined;
  /** 式要素の計算式文字列を取得する（未登録・式以外ならエラー） */
  getExpression(name: string): string;
}

/**
 * 値要素の想定値を一時的に上書きした上で式を評価する。コード提案画面でのライブ入力
 * （その場でパラメータを変えて計算結果を確認する機能）のために使う。登録内容自体は変更しない。
 */
export function evaluateFormulaWithOverrides(name: string, lookup: EvalLookup, overrides: Readonly<Record<string, number>>): number {
  const wrapped: EvalLookup = {
    get: (n) => {
      const el = lookup.get(n);
      if (el && el.kind === 'value' && Object.prototype.hasOwnProperty.call(overrides, n)) {
        return { ...el, assumedValue: overrides[n] };
      }
      return el;
    },
    getExpression: (n) => lookup.getExpression(n)
  };
  return evaluateFormula(name, wrapped);
}

/**
 * 想定値を用いて式を実数ベースで評価する（式の連鎖評価 FR-08、計算結果プレビュー FR-19a）。
 * これは提案コード（固定小数点整数演算）の実行結果を模擬するものではなく、
 * 仕様書上の本来の（実数ベースの）計算式をそのまま評価する参考値である。
 */
export function evaluateFormula(name: string, lookup: EvalLookup, visiting: ReadonlySet<string> = new Set()): number {
  if (visiting.has(name)) {
    throw new EvalError(`循環参照が検出されました: ${[...visiting, name].join(' -> ')}`);
  }
  const el = lookup.get(name);
  if (!el || el.kind !== 'formula') {
    throw new EvalError(`${name} は式要素ではありません`);
  }
  const ast = parseExpression(lookup.getExpression(name));
  const nextVisiting = new Set(visiting);
  nextVisiting.add(name);
  return evaluateExpr(ast, lookup, nextVisiting);
}

export function evaluateExpr(node: Expr, lookup: EvalLookup, visiting: ReadonlySet<string> = new Set()): number {
  switch (node.type) {
    case 'num':
      return node.value;
    case 'const':
      return Math.PI;
    case 'ident': {
      const el = lookup.get(node.name);
      if (!el) throw new EvalError(`未登録の識別子です: ${node.name}`);
      if (el.kind === 'value') return effectiveAssumedValue(el);
      if (el.kind === 'formula') return evaluateFormula(node.name, lookup, visiting);
      throw new EvalError(`${node.name} は関数要素のため値として参照できません`);
    }
    case 'unary': {
      const v = evaluateExpr(node.expr, lookup, visiting);
      switch (node.op) {
        case '-':
          return -v;
        case '+':
          return v;
        case '~':
          return ~Math.trunc(v);
      }
      break;
    }
    case 'binary': {
      const l = evaluateExpr(node.left, lookup, visiting);
      const r = evaluateExpr(node.right, lookup, visiting);
      switch (node.op) {
        case '+':
          return l + r;
        case '-':
          return l - r;
        case '*':
          return l * r;
        case '/':
          return l / r;
        case '%':
          return Math.trunc(l) % Math.trunc(r);
        case '&':
          return Math.trunc(l) & Math.trunc(r);
        case '|':
          return Math.trunc(l) | Math.trunc(r);
        case '<<':
          return Math.trunc(l) << Math.trunc(r);
        case '>>':
          return Math.trunc(l) >> Math.trunc(r);
      }
      break;
    }
    case 'call': {
      const args = node.args.map((a) => evaluateExpr(a, lookup, visiting));
      const el = lookup.get(node.name);
      const mathKind: MathFunctionKind | undefined =
        el && el.kind === 'function' ? el.mathFunction : MATH_FUNCTION_ALIASES[node.name];
      if (!mathKind) throw new EvalError(`未対応の関数です: ${node.name}`);
      const x = args[0] ?? 0;
      if (mathKind === 'convert') {
        // 単位変換は単一の数学的定義を持たないため、登録済みの変換係数を使う（未登録なら1＝変換なし）
        const factor = el && el.kind === 'function' ? (el.conversionFactor ?? 1) : 1;
        return x * factor;
      }
      return applyMathFunction(mathKind, x);
    }
  }
  throw new EvalError('評価できないノードです');
}

function applyMathFunction(kind: Exclude<MathFunctionKind, 'convert'>, x: number): number {
  switch (kind) {
    case 'sin':
      return Math.sin(x);
    case 'cos':
      return Math.cos(x);
    case 'tan':
      return Math.tan(x);
    case 'asin':
      return Math.asin(x);
    case 'acos':
      return Math.acos(x);
    case 'atan':
      return Math.atan(x);
    case 'sqrt':
      return Math.sqrt(x);
    case 'abs':
      return Math.abs(x);
  }
}
