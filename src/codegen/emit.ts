import { isReservedForCompiler } from '../model/validation';

/**
 * 中間変数名を生成する（FR-18f）。処理系のために予約された識別子
 * （先頭が二重アンダースコア、またはアンダースコア+大文字）を避ける。
 * 現在の既定の生成方針（FR-18e）では、式は可能な限り単一の式文として出力し、
 * 中間変数は導入しないが、将来的な再利用・可読性向上のためのヘルパーとして用意する。
 */
export function generateTempName(baseIndex: number, existingNames: ReadonlySet<string>): string {
  let index = baseIndex;
  for (;;) {
    const candidate = `tmp${index}`;
    if (!isReservedForCompiler(candidate) && !existingNames.has(candidate)) {
      return candidate;
    }
    index++;
  }
}
