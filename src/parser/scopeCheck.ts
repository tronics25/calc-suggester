import type { AnalyzeResult, ElementLookup } from './analyze';
import { isBlockPathVisibleFrom } from '../model/types';

export interface ScopeViolation {
  /** 参照先の要素名 */
  name: string;
  /** 参照先要素が実際に属するブロックの経路 */
  targetBlockPath: string[];
}

/**
 * `analyzeExpr` が収集した「登録済みとして解決できた」参照（値/式/直接名指定の関数）について、
 * それぞれの参照先要素が、参照元の式（`formulaBlockPath` にいる）から見える位置にあるかを検査する。
 * コードブロックは無制限に入れ子にでき、内側のブロックから外側の要素は参照できるが、
 * 外側から内側の要素は参照できない（{@link isBlockPathVisibleFrom}）。
 */
export function checkScopeViolations(
  analysis: Pick<AnalyzeResult, 'referencedElementNames' | 'referencedFunctionNames'>,
  lookup: ElementLookup,
  formulaBlockPath: string[] | undefined
): ScopeViolation[] {
  const violations: ScopeViolation[] = [];
  const names = [...analysis.referencedElementNames, ...analysis.referencedFunctionNames];
  for (const name of names) {
    const el = lookup.get(name);
    if (!el) continue; // 未登録は analyzeExpr 側で別途扱われるためここでは無視する
    const targetBlockPath = el.blockPath ?? [];
    if (!isBlockPathVisibleFrom(formulaBlockPath, targetBlockPath)) {
      violations.push({ name, targetBlockPath });
    }
  }
  return violations;
}
