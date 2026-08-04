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
  /**
   * この要素が直接属するコードブロックの経路（ルート直下からのブロック名の列）。
   * 未指定/空配列はコンポーネント直下（ブロックの外）を意味する。
   * ブロックは無制限に入れ子にでき、内側のブロックから外側の要素は参照できるが、
   * 外側から内側の要素は参照できない（{@link isBlockPathVisibleFrom}）。
   */
  blockPath?: string[];
}

/**
 * コンポーネント内に作成する、名前付きのコードブロック（無制限に入れ子可能）。
 * ブロック自体は値・式・関数のような「要素」ではなく、要素をまとめる純粋な入れ物。
 */
export interface Block {
  /** ブロック自身の名前（同じ親の中で一意） */
  name: string;
  /** 所属コンポーネントID */
  componentId: string;
  /** このブロックの親ブロックの経路（このブロック自身の名前は含まない）。ルート直下なら空配列 */
  parentPath: string[];
}

/** ブロックの完全な経路（ルート直下からこのブロック自身までのブロック名の列）。 */
export function blockFullPath(block: Block): string[] {
  return [...block.parentPath, block.name];
}

/**
 * `targetPath` にある要素/ブロックが、`fromPath` にいる式から参照可能かどうか。
 * 内側（fromPath側がより深い）から外側（targetPathがその祖先、または同じ経路）は参照可能、
 * 逆（外側から内側）は不可 — targetPath が fromPath の祖先パス（またはfromPath自身）である場合のみ true。
 */
export function isBlockPathVisibleFrom(fromPath: string[] | undefined, targetPath: string[] | undefined): boolean {
  const from = fromPath ?? [];
  const target = targetPath ?? [];
  if (target.length > from.length) return false;
  return target.every((name, i) => from[i] === name);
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
