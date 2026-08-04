import type { Expr } from '../parser/ast';
import { parseExpression } from '../parser/parser';
import type { ElementLookup } from '../parser/analyze';
import type { MathFunctionKind, Range } from '../model/types';
import { MATH_FUNCTION_ALIASES } from '../model/types';

export class RangeInferError extends Error {}

const SAMPLE_COUNT = 33;

function mathFn(kind: Exclude<MathFunctionKind, 'convert'>): (x: number) => number {
  switch (kind) {
    case 'sin':
      return Math.sin;
    case 'cos':
      return Math.cos;
    case 'tan':
      return Math.tan;
    case 'asin':
      return Math.asin;
    case 'acos':
      return Math.acos;
    case 'atan':
      return Math.atan;
    case 'sqrt':
      return Math.sqrt;
    case 'abs':
      return Math.abs;
  }
}

/**
 * 数学関数の出力値域を推定する（簡易な値域見積もり。8章の前提どおり厳密な数値解析は対象外）。
 * sin/cos/tan等の非単調な関数には、定義域を等間隔サンプリングする汎用的な近似手法を使う。
 * 'convert'（単位変換）は単一の数学的定義を持たないため、登録済みの変換係数を使った
 * 単純な線形変換として扱う（conversionFactor省略時は1＝変換なしとして扱う）。
 */
export function estimateFunctionOutputRange(kind: MathFunctionKind, domain: Range, conversionFactor?: number): Range {
  if (kind === 'convert') {
    const factor = conversionFactor ?? 1;
    const a = domain.min * factor;
    const b = domain.max * factor;
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const fn = mathFn(kind);
  let min = Infinity;
  let max = -Infinity;
  const steps = SAMPLE_COUNT - 1;
  for (let i = 0; i <= steps; i++) {
    const t = domain.min + ((domain.max - domain.min) * i) / (steps || 1);
    const y = fn(t);
    if (Number.isFinite(y)) {
      if (y < min) min = y;
      if (y > max) max = y;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeInferError(`関数(${kind})の出力値域を推定できませんでした（定義域が特異点を含む可能性があります）`);
  }
  return { min, max };
}

/**
 * 式ASTから実数（物理量）ベースの値域を推定する。式要素を参照している場合は、
 * その式の計算式へ透過的に再帰し、末端の値要素の値域まで辿る（値域推定のみの目的。
 * コード生成では参照先の式は変数名としてそのまま扱う点に注意、FR-19）。
 */
export function inferRealRange(
  expr: Expr,
  lookup: ElementLookup,
  formulaExprCache: Map<string, Expr> = new Map(),
  visiting: ReadonlySet<string> = new Set()
): Range {
  switch (expr.type) {
    case 'num':
      return { min: expr.value, max: expr.value };
    case 'const':
      return { min: Math.PI, max: Math.PI };
    case 'ident': {
      const el = lookup.get(expr.name);
      if (!el) throw new RangeInferError(`未登録の識別子です: ${expr.name}`);
      if (el.kind === 'value') return { ...el.range };
      if (el.kind === 'formula') {
        if (visiting.has(expr.name)) {
          throw new RangeInferError(`循環参照が検出されました: ${expr.name}`);
        }
        let ast = formulaExprCache.get(expr.name);
        if (!ast) {
          ast = parseExpression(el.expression);
          formulaExprCache.set(expr.name, ast);
        }
        const nextVisiting = new Set(visiting);
        nextVisiting.add(expr.name);
        return inferRealRange(ast, lookup, formulaExprCache, nextVisiting);
      }
      throw new RangeInferError(`${expr.name} は関数要素のため値として参照できません`);
    }
    case 'unary': {
      const r = inferRealRange(expr.expr, lookup, formulaExprCache, visiting);
      if (expr.op === '-') return { min: -r.max, max: -r.min };
      if (expr.op === '+') return r;
      return { min: -r.max - 1, max: -r.min - 1 };
    }
    case 'binary': {
      const l = inferRealRange(expr.left, lookup, formulaExprCache, visiting);
      const r = inferRealRange(expr.right, lookup, formulaExprCache, visiting);
      switch (expr.op) {
        case '+':
          return { min: l.min + r.min, max: l.max + r.max };
        case '-':
          return { min: l.min - r.max, max: l.max - r.min };
        case '*': {
          const c = [l.min * r.min, l.min * r.max, l.max * r.min, l.max * r.max];
          return { min: Math.min(...c), max: Math.max(...c) };
        }
        case '/': {
          // 分母の値域に0が含まれる場合、コード生成側(scalePlan.ts)はゼロ除算に対する
          // if/elseガードを自動的に挿入するため、ここで生成を止める必要はない。
          // 値域はあくまで参考情報（オーバーフローの簡易見積もり）であるため、
          // 4隅（コーナー）による単純な近似のみを行う（0付近の特異点は考慮しない簡易対応）。
          const c = [l.min / r.min, l.min / r.max, l.max / r.min, l.max / r.max].filter(Number.isFinite);
          if (c.length === 0) return { min: 0, max: 0 };
          return { min: Math.min(...c), max: Math.max(...c) };
        }
        case '%': {
          const bound = Math.max(Math.abs(r.min), Math.abs(r.max));
          return { min: -bound, max: bound };
        }
        case '&':
        case '|': {
          const bound = Math.max(Math.abs(l.min), Math.abs(l.max), Math.abs(r.min), Math.abs(r.max));
          return { min: -bound, max: bound };
        }
        case '<<': {
          const shift = Math.max(Math.abs(r.min), Math.abs(r.max));
          const factor = Math.pow(2, shift);
          return { min: l.min * factor, max: l.max * factor };
        }
        case '>>': {
          const shift = Math.max(Math.abs(r.min), Math.abs(r.max));
          const factor = Math.pow(2, shift);
          return { min: l.min / factor, max: l.max / factor };
        }
      }
      break;
    }
    case 'call': {
      if (expr.args.length !== 1) {
        throw new RangeInferError(`関数 ${expr.name} は引数を1つ取る想定です`);
      }
      const argRange = inferRealRange(expr.args[0], lookup, formulaExprCache, visiting);
      const el = lookup.get(expr.name);
      const kind: MathFunctionKind | undefined = el && el.kind === 'function' ? el.mathFunction : MATH_FUNCTION_ALIASES[expr.name];
      if (!kind) throw new RangeInferError(`未対応の関数です: ${expr.name}`);
      const conversionFactor = el && el.kind === 'function' ? el.conversionFactor : undefined;
      return estimateFunctionOutputRange(kind, argRange, conversionFactor);
    }
  }
  throw new RangeInferError('値域を推定できないノードです');
}
