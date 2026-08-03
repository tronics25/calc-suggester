import { fitsInDataType, WIDENING_ORDER, type DataType } from '../model/dataTypes';

export interface IntRange {
  min: bigint;
  max: bigint;
}

/** 値域を表現できる最小のデータ型を選定する（ビット幅昇順で最初に収まるもの）。FR-18 */
export function pickMinimalType(range: IntRange): DataType | undefined {
  for (const t of WIDENING_ORDER) {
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
