import type { DataType } from './dataTypes';

/**
 * 'convert' は単位変換専用の種別（例: degree→radian）。sin等と異なり単一の数学的定義を
 * 持たない（登録するたびに変換内容が異なる）ため、一般名の記法（MATH_FUNCTION_ALIASES）は
 * 持たず、常に登録済みの要素名を直接呼び出す形でのみ使用する。
 */
export type MathFunctionKind = 'sin' | 'cos' | 'tan' | 'asin' | 'acos' | 'atan' | 'sqrt' | 'abs' | 'convert';

export const MATH_FUNCTION_KINDS: MathFunctionKind[] = ['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sqrt', 'abs', 'convert'];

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
  sqrt: 'sqrt',
  abs: 'abs'
};

/** sin, cos, tan の「引数」、asin, acos, atan の「戻り値」にあたる角度の単位。 */
export type AngleUnit = 'radian' | 'degree';

/** 順方向の三角関数（角度を引数に取り、無次元の比を返す）。 */
export const FORWARD_TRIG_KINDS: readonly MathFunctionKind[] = ['sin', 'cos', 'tan'];
/** 逆三角関数（無次元の比を引数に取り、角度を返す）。 */
export const INVERSE_TRIG_KINDS: readonly MathFunctionKind[] = ['asin', 'acos', 'atan'];

/** 指定した数学関数種別が、角度の単位（radian/degree）を選択する対象かどうか。 */
export function isTrigKind(kind: MathFunctionKind): boolean {
  return FORWARD_TRIG_KINDS.includes(kind) || INVERSE_TRIG_KINDS.includes(kind);
}

/**
 * 単位を持たない（引数・戻り値のどちらも常に無次元として扱う）数学関数種別。
 * 単位（argUnit/returnUnit）は計算処理そのものには影響せず、表示および単位の自動橋渡し
 * （FR-16a）でのマッチングにのみ使われる情報だが、sqrt/absは入出力の物理量が常に一致する
 * （absは符号を外すだけ、sqrtは実用上ほぼ無次元の値に対して使われる）ため、単位欄自体を持たない。
 */
export const UNITLESS_KINDS: readonly MathFunctionKind[] = ['sqrt', 'abs'];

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

/** コードブロック内での要素の公開範囲。'public'はコンポーネント内のどの式からも参照可能、'private'は同じブロックの中からのみ参照可能。 */
export type BlockVisibility = 'public' | 'private';

interface ElementBase {
  name: string;
  /** 所属コンポーネントID（プロジェクトルート相対パス。ルート自体は ""）。FR-30 */
  componentId: string;
  bookmark?: Bookmark;
  /** この要素が直接属するコードブロックの名前。未指定はコンポーネント直下（ブロックの外）を意味する。 */
  blockName?: string;
  /** blockName が設定されている場合の公開範囲（public/private）。blockName未指定時は無視される。 */
  visibility?: BlockVisibility;
}

/**
 * コンポーネント直下に作成する、名前付きのコードブロック（入れ子不可、1階層のみ）。
 * ブロック自体は値・式・関数のような「要素」ではなく、要素をまとめる純粋な入れ物で、
 * 中は常に Public / Private の2区画に分かれる。
 */
export interface Block {
  /** ブロック自身の名前（同じコンポーネント内で一意） */
  name: string;
  /** 所属コンポーネントID */
  componentId: string;
}

/**
 * `target`（ある要素）が、`fromBlockName` にいる式から参照可能かどうか。
 * - コンポーネント直下（ブロックの外）の要素は、そのコンポーネント内のどこからでも参照可能。
 * - ブロックの Public 要素は、そのコンポーネント内のどこからでも参照可能。
 * - ブロックの Private 要素は、同じブロックに属する式からのみ参照可能。
 */
export function isReferenceVisible(fromBlockName: string | undefined, target: { blockName?: string; visibility?: BlockVisibility }): boolean {
  if (!target.blockName) return true;
  if (target.visibility === 'public') return true;
  return fromBlockName === target.blockName;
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
  /**
   * mathFunction が 'convert' の場合の変換係数（実数値ベース）。
   * プレビュー評価では real_output = real_input * conversionFactor として扱う
   * （例: degree→radianなら Math.PI / 180）。convert以外では未使用。
   */
  conversionFactor?: number;
  /**
   * mathFunction が三角関数（sin/cos/tan/asin/acos/atan）の場合の、角度側の単位。
   * sin/cos/tanでは引数の、asin/acos/atanでは戻り値の単位を表す（もう片方は無次元のため
   * 単位を持たない）。プレビュー・固定小数点シミュレーションの計算で、'degree'の場合は
   * 内部でラジアンとの変換を行った上でMath.sin等（常にラジアン前提）を適用する。
   * argUnit/returnUnitの該当する側にも、同じ文字列('degree'/'radian')が併せて設定される
   * （表示・convert関数の自動選定でのマッチングのため）。
   */
  angleUnit?: AngleUnit;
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
  blocksFilePath: string;
}

export interface ProjectSettings {
  defaultTolerance?: number;
  /**
   * 生成コードで使用するC言語の型名を上書きする（例: T_INT32, T_UINT32等の独自typedefを使う場合）。
   * 未指定の型は既定の <stdint.h> 名（int32_t等）を使う。
   */
  typeNames?: Partial<Record<DataType, string>>;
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
