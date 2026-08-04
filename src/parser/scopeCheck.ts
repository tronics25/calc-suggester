import type { AnalyzeResult, ElementLookup } from './analyze';
import { isReferenceVisible } from '../model/types';

export interface ScopeViolation {
  /** 参照先の要素名 */
  name: string;
  /** 参照先要素が実際に属するブロック名（コンポーネント直下なら undefined） */
  targetBlockName?: string;
}

/**
 * `analyzeExpr` が収集した「登録済みとして解決できた」参照（値/式/直接名指定の関数）について、
 * それぞれの参照先要素が、参照元の式（`formulaBlockName` にいる）から見える位置にあるかを検査する。
 * ブロックのPublic要素・コンポーネント直下の要素はコンポーネント内のどこからでも参照可能、
 * Private要素は同じブロックの中からのみ参照可能（{@link isReferenceVisible}）。
 */
export function checkScopeViolations(
  analysis: Pick<AnalyzeResult, 'referencedElementNames' | 'referencedFunctionNames'>,
  lookup: ElementLookup,
  formulaBlockName: string | undefined
): ScopeViolation[] {
  const violations: ScopeViolation[] = [];
  const names = [...analysis.referencedElementNames, ...analysis.referencedFunctionNames];
  for (const name of names) {
    const el = lookup.get(name);
    if (!el) continue; // 未登録は analyzeExpr 側で別途扱われるためここでは無視する
    if (!isReferenceVisible(formulaBlockName, el)) {
      violations.push({ name, targetBlockName: el.blockName });
    }
  }
  return violations;
}
