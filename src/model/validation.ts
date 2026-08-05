import type { Element } from './types';
import { dataTypeRange, type DataType } from './dataTypes';

/**
 * 値域にスケール係数を適用した結果（実際にC言語の変数へ格納される整数の範囲）が、
 * 指定したデータ型の表現範囲に収まっているかを確認する。収まらない場合はエラーメッセージを返す。
 * FR-18のオーバーフロー回避は式のコード生成時に自動で行われるが、値・関数要素そのものの登録内容
 * （値域・スケール係数・データ型の組み合わせ）が最初から矛盾していないかは、登録時点で検出する。
 */
function checkScaledRangeFitsType(
  range: { min: number; max: number },
  scale: number,
  dataType: DataType,
  label: string
): string | undefined {
  const scaledMin = BigInt(Math.floor(range.min * scale));
  const scaledMax = BigInt(Math.ceil(range.max * scale));
  const typeRange = dataTypeRange(dataType);
  if (scaledMin < typeRange.min || scaledMax > typeRange.max) {
    return (
      `${label}の値域 [${range.min}, ${range.max}] にスケール係数 ${scale} を適用すると ` +
      `[${scaledMin}, ${scaledMax}] となり、データ型 ${dataType} の表現範囲 [${typeRange.min}, ${typeRange.max}] を超えています。` +
      '値域・スケール係数・データ型のいずれかを見直してください。'
    );
  }
  return undefined;
}

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
  'extern', 'float', 'for', 'goto', 'if', 'int', 'long', 'register', 'return', 'short', 'signed',
  'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
  'inline', 'restrict', '_Bool', '_Complex', '_Imaginary'
]);

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 要素名がC言語の識別子として有効か（FR-01）。予約語は不可。 */
export function isValidCIdentifier(name: string): boolean {
  return IDENTIFIER_RE.test(name) && !C_KEYWORDS.has(name);
}

/** 処理系のために予約された識別子か（先頭が二重アンダースコア、またはアンダースコア+大文字）。FR-18f */
export function isReservedForCompiler(name: string): boolean {
  return /^__/.test(name) || /^_[A-Z]/.test(name);
}

export interface NameConflict {
  name: string;
  existingKind: string;
  existingComponentId: string;
}

/** 要素名の一意性チェック（FR-13）。既存要素と同名なら警告用の情報を返す。 */
export function findNameConflict(
  name: string,
  existing: { name: string; kind: string; componentId: string }[]
): NameConflict | undefined {
  const found = existing.find((e) => e.name === name);
  if (!found) return undefined;
  return { name, existingKind: found.kind, existingComponentId: found.componentId };
}

/**
 * 有向グラフの循環検出（DFS、灰色/黒色マーキング）。
 * 循環が見つかった場合、循環を構成するノード名の並び（先頭=末尾）を返す。FR-09
 */
export function detectCycle(graph: Map<string, string[]>): string[] | undefined {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];

  function dfs(node: string): string[] | undefined {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const c = color.get(next) ?? WHITE;
      if (c === WHITE) {
        const cycle = dfs(next);
        if (cycle) return cycle;
      } else if (c === GRAY) {
        const idx = stack.indexOf(next);
        return [...stack.slice(idx), next];
      }
    }
    stack.pop();
    color.set(node, BLACK);
    return undefined;
  }

  for (const node of graph.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) {
      const cycle = dfs(node);
      if (cycle) return cycle;
    }
  }
  return undefined;
}

/**
 * 保存前の基本的な整合性チェック。値域の大小関係、および値要素の想定値が
 * 値域内にあることを確認する（FR-02a）。値域が逆転していると、加減算の値域推定
 * （codegen/rangeInfer.ts）が正しく機能しなくなるため、登録時点で弾く。
 * スケール係数（scale/argScale/returnScale）は0や負の値だと固定小数点表現として意味を
 * なさない（0は分数計算の0除算で内部エラーになり、負の値は符号が反転した不可解なコードになる）
 * ため、正の数であることも検証する。
 */
export function validateElement(element: Element): string | undefined {
  if (element.blockName && element.visibility !== 'public' && element.visibility !== 'private') {
    return `コードブロック "${element.blockName}" に所属する要素には、公開範囲（Public/Private）を指定してください。`;
  }
  if (element.kind === 'value') {
    if (element.range.min > element.range.max) {
      return `値域が不正です（最小値 ${element.range.min} が最大値 ${element.range.max} を超えています）。`;
    }
    if (element.assumedValue !== undefined && (element.assumedValue < element.range.min || element.assumedValue > element.range.max)) {
      return `想定値 ${element.assumedValue} が値域 [${element.range.min}, ${element.range.max}] の範囲外です（FR-02a）。`;
    }
    if (element.scale <= 0) {
      return `スケール係数は正の数にしてください（現在: ${element.scale}）。0や負の値は固定小数点表現として使用できません。`;
    }
    const rangeTypeError = checkScaledRangeFitsType(element.range, element.scale, element.dataType, '値');
    if (rangeTypeError) return rangeTypeError;
  }
  if (element.kind === 'formula') {
    if (element.requiredPrecision < 0) {
      return `要求精度は0以上の整数にしてください（現在: ${element.requiredPrecision}）。`;
    }
  }
  if (element.kind === 'function') {
    if (element.argRange.min > element.argRange.max) {
      return `引数の有効範囲が不正です（最小値 ${element.argRange.min} が最大値 ${element.argRange.max} を超えています）。`;
    }
    if (element.argScale <= 0) {
      return `引数の倍率は正の数にしてください（現在: ${element.argScale}）。`;
    }
    if (element.returnScale <= 0) {
      return `戻り値の倍率は正の数にしてください（現在: ${element.returnScale}）。`;
    }
    const argRangeTypeError = checkScaledRangeFitsType(element.argRange, element.argScale, element.argType, '引数');
    if (argRangeTypeError) return argRangeTypeError;
  }
  return undefined;
}
