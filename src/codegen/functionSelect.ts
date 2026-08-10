import type { FunctionElement, MathFunctionKind, Range } from '../model/types';
import { Fraction } from './fraction';

export interface FunctionSelection {
  element: FunctionElement;
  /**
   * 適合する他の候補（elementと同じmathFunctionで、有効入力範囲も条件を満たすが選ばれなかったもの）。
   * 複数登録されている場合、コード提案に「複数案」として提示するために使う。
   */
  alternatives: FunctionElement[];
}

/**
 * 呼び出しの数学関数種別・引数の実値域・自然なスケールに対し、登録済み関数要素から
 * 適合するものを選定する（FR-05, FR-16）。適合候補が無ければ undefined を返す。
 * 選定基準: (1) 有効入力範囲が引数の推定値域を包含すること (2) 複数候補があれば、
 * 引数の自然なスケールと関数の要求スケールが一致し追加の倍率調整が不要なものを優先する。
 * 選ばれなかった適合候補は alternatives として返す（複数案の提示に使う）。
 */
export function selectFunction(
  mathKind: MathFunctionKind,
  argRealRange: Range,
  argNaturalScale: Fraction,
  candidates: readonly FunctionElement[]
): FunctionSelection | undefined {
  const matching = candidates.filter((c) => c.mathFunction === mathKind);
  const covering = matching.filter((c) => argRealRange.min >= c.argRange.min && argRealRange.max <= c.argRange.max);
  if (covering.length === 0) return undefined;

  const exact = covering.find((c) => Fraction.fromReal(c.argScale).equals(argNaturalScale));
  const chosen = exact ?? covering[0];
  const alternatives = covering.filter((c) => c !== chosen);
  return { element: chosen, alternatives };
}
