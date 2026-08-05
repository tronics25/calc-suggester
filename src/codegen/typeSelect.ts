import { fitsInDataType, TYPE_SELECTION_PREFERENCE_ORDER, WIDENING_ORDER, type DataType } from '../model/dataTypes';

export interface IntRange {
  min: bigint;
  max: bigint;
}

/**
 * 値域を表現できる最小のデータ型を選定する（FR-18）。符号付き型をビット幅昇順で優先的に試し、
 * 符号付き最大のINT64でも値域が収まらない場合にのみ、符号なし型（最終的にはUINT64）を試す
 * （TYPE_SELECTION_PREFERENCE_ORDER参照）。符号なし型のほうがビット幅が狭くて済む場合であっても、
 * MISRA-C等が問題視する符号付き/符号なしの混在を避けるため、あえて符号付きのより広い型を優先する。
 */
export function pickMinimalType(range: IntRange): DataType | undefined {
  for (const t of TYPE_SELECTION_PREFERENCE_ORDER) {
    if (fitsInDataType(range, t)) return t;
  }
  return undefined;
}

export function widerOf(a: DataType, b: DataType): DataType {
  return WIDENING_ORDER.indexOf(a) >= WIDENING_ORDER.indexOf(b) ? a : b;
}

export function isNarrower(a: DataType, b: DataType): boolean {
  return WIDENING_ORDER.indexOf(a) < WIDENING_ORDER.indexOf(b);
}
