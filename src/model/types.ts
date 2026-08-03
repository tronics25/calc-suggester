import type { DataType } from './dataTypes';

export type MathFunctionKind = 'sin' | 'cos' | 'tan' | 'asin' | 'acos' | 'atan' | 'sqrt';

export const MATH_FUNCTION_KINDS: MathFunctionKind[] = ['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sqrt'];

/** 数式中の呼び出し記法（sin, sqrt, atan 等）を数学関数種別へ正規化するためのエイリアス表。 */
export const MATH_FUNCTION_ALIASES: Record<string, MathFunctionKind> = {
  sin: 'sin',
  cos: 'cos',
  tan: 'tan',
  asin: 'asin',
  arcsin: 'asin',
  acos: 'acos',
  arccos: 'acos',
  atan: 'atan',
  arctan: 'atan',
  sqrt: 'sqrt'
};

export interface Range {
  min: number;
  max: number;
}

export interface Bookmark {
  /** プロジェクトルートからの相対パス（posix区切り）。FR-23d */
  file: string;
  /** 0始まりの行番号 */
  line: number;
  /** 登録時点の該当行テキスト（自動補正のアンカー情報）。FR-23e */
  anchor: string;
  /** 自動補正で一意に特定できなかった場合 false。FR-23g */
  resolved: boolean;
}

interface ElementBase {
  name: string;
  /** 所属コンポーネントID（プロジェクトルート相対パス。ルート自体は ""）。FR-30 */
  componentId: string;
  bookmark?: Bookmark;
}

export interface ValueElement extends ElementBase {
  kind: 'value';
  unit?: string;
  range: Range;
  dataType: DataType;
  /** 固定小数点表現を得るための実数倍率（10^xに限らず単位変換係数等も許容）。FR-02 */
  scale: number;
  /**
   * コード提案プレビュー用の想定値（値域内）。FR-02a
   * 任意項目。未設定の場合は値域の中央値を使う（{@link effectiveAssumedValue}）。
   */
  assumedValue?: number;
}

/** 想定値が未設定の場合、値域の中央値をプレビュー計算に使う。 */
export function effectiveAssumedValue(el: ValueElement): number {
  return el.assumedValue ?? (el.range.min + el.range.max) / 2;
}

/**
 * 式要素についてコード提案がすでに行われた場合の生成結果メタ情報。
 * 他の式から参照される際、再生成せずこの情報（実際にエディタへ挿入済みのコードが
 * 前提とするスケール・型）をそのまま使う（FR-19: 参照先の式はそのまま変数として読み込む）。
 */
export interface FormulaGenerationState {
  status: 'proposed' | 'inserted';
  /** シリアライズされた分数表現 "分子/分母"（例: "1000000/1"） */
  resultScale: string;
  resultType: DataType;
}

export interface FormulaElement extends ElementBase {
  kind: 'formula';
  expression: string;
  /** 要求精度（小数点以下の桁数）。FR-03 */
  requiredPrecision: number;
  unit?: string;
  preferredDataType: DataType;
  generationState?: FormulaGenerationState;
}

export interface FunctionElement extends ElementBase {
  kind: 'function';
  mathFunction: MathFunctionKind;
  argType: DataType;
  argUnit?: string;
  argScale: number;
  argRange: Range;
  returnType: DataType;
  returnUnit?: string;
  returnScale: number;
  /** 精度（有効桁数の目安）。FR-04 */
  precision: number;
}

export type Element = ValueElement | FormulaElement | FunctionElement;
export type ElementKind = Element['kind'];

export interface UnregisteredElement {
  kind: 'unregistered';
  name: string;
  /** 関数呼び出し記法由来なら 'function' を示唆する。FR-06b */
  originHint: 'value-or-formula' | 'function';
  /** この識別子を参照している式要素名の一覧 */
  referencedBy: string[];
}

export type ElementOrUnregistered = Element | UnregisteredElement;

export interface Component {
  /** プロジェクトルートからの相対パス（posix区切り）。ルート自体は "" */
  id: string;
  configFolderAbsPath: string;
  elementsFilePath: string;
}

export interface ProjectSettings {
  defaultTolerance?: number;
}

export function isValueElement(e: ElementOrUnregistered): e is ValueElement {
  return e.kind === 'value';
}
export function isFormulaElement(e: ElementOrUnregistered): e is FormulaElement {
  return e.kind === 'formula';
}
export function isFunctionElement(e: ElementOrUnregistered): e is FunctionElement {
  return e.kind === 'function';
}
export function isUnregistered(e: ElementOrUnregistered): e is UnregisteredElement {
  return e.kind === 'unregistered';
}
