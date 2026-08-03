export type DataType = 'INT8' | 'UINT8' | 'INT16' | 'UINT16' | 'INT32' | 'UINT32' | 'INT64' | 'UINT64';

export const ALL_DATA_TYPES: DataType[] = [
  'INT8',
  'UINT8',
  'INT16',
  'UINT16',
  'INT32',
  'UINT32',
  'INT64',
  'UINT64'
];

export const DATA_TYPE_BITS: Record<DataType, number> = {
  INT8: 8,
  UINT8: 8,
  INT16: 16,
  UINT16: 16,
  INT32: 32,
  UINT32: 32,
  INT64: 64,
  UINT64: 64
};

export const DATA_TYPE_SIGNED: Record<DataType, boolean> = {
  INT8: true,
  UINT8: false,
  INT16: true,
  UINT16: false,
  INT32: true,
  UINT32: false,
  INT64: true,
  UINT64: false
};

/** 実際にコードへ出力するC言語の型名（<stdint.h>前提）。 */
export const C_TYPE_NAMES: Record<DataType, string> = {
  INT8: 'int8_t',
  UINT8: 'uint8_t',
  INT16: 'int16_t',
  UINT16: 'uint16_t',
  INT32: 'int32_t',
  UINT32: 'uint32_t',
  INT64: 'int64_t',
  UINT64: 'uint64_t'
};

/** ビット幅の昇順（同ビット幅では符号付きを先に）。型の拡大候補を探索する順序として使う。 */
export const WIDENING_ORDER: DataType[] = [
  'INT8',
  'UINT8',
  'INT16',
  'UINT16',
  'INT32',
  'UINT32',
  'INT64',
  'UINT64'
];

export function dataTypeRange(t: DataType): { min: bigint; max: bigint } {
  const bits = BigInt(DATA_TYPE_BITS[t]);
  if (DATA_TYPE_SIGNED[t]) {
    const max = (1n << (bits - 1n)) - 1n;
    const min = -(1n << (bits - 1n));
    return { min, max };
  }
  return { min: 0n, max: (1n << bits) - 1n };
}

export function fitsInDataType(range: { min: bigint; max: bigint }, t: DataType): boolean {
  const r = dataTypeRange(t);
  return range.min >= r.min && range.max <= r.max;
}
