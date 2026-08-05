import { describe, expect, it } from 'vitest';
import { isNarrower, pickMinimalType, widerOf } from '../src/codegen/typeSelect';

describe('pickMinimalType — prefers a wider signed type over a same/narrower-width unsigned type (MISRA-C signed/unsigned mixing avoidance)', () => {
  it('picks the smallest signed type when the range is small and fits it', () => {
    expect(pickMinimalType({ min: -10n, max: 10n })).toBe('INT8');
    expect(pickMinimalType({ min: 0n, max: 100n })).toBe('INT8');
  });

  it('prefers a wider signed type (INT16) over a same-width unsigned type (UINT8) when the range exceeds signed INT8 but not signed INT16', () => {
    // 200はINT8(最大127)には収まらないが、UINT8(最大255)にもINT16(最大32767)にも収まる。
    // 符号なし(UINT8)より、より広い符号付き(INT16)を優先する。
    const result = pickMinimalType({ min: 0n, max: 200n });
    expect(result).toBe('INT16');
    expect(result).not.toBe('UINT8');
  });

  it('prefers INT64 over UINT32 when the range exceeds signed INT32 but fits both UINT32 and INT64 (the user-reported scenario)', () => {
    // 3,000,000,000 はINT32(最大約21.4億)には収まらないが、UINT32(最大約42.9億)にもINT64にも収まる。
    // 符号なし(UINT32)より、より広い符号付き(INT64)を優先する（MISRA-Cの符号混在を避けるため）。
    const result = pickMinimalType({ min: 0n, max: 3_000_000_000n });
    expect(result).toBe('INT64');
    expect(result).not.toBe('UINT32');
  });

  it('falls back to UINT64 only when even the widest signed type (INT64) cannot represent the range', () => {
    // INT64の最大値(2^63-1)を超え、UINT64の最大値(2^64-1)には収まる範囲
    const overInt64Max = (1n << 63n) + 100n;
    const result = pickMinimalType({ min: 0n, max: overInt64Max });
    expect(result).toBe('UINT64');
  });

  it('returns undefined when the range exceeds even UINT64 (unrepresentable, existing overflow-avoidance-impossible case)', () => {
    const overUint64Max = (1n << 64n) + 1n;
    expect(pickMinimalType({ min: 0n, max: overUint64Max })).toBeUndefined();
  });

  it('still picks an unsigned type when the range genuinely needs the extra headroom only unsigned of that width provides (near UINT64 max)', () => {
    const nearUint64Max = (1n << 64n) - 1n; // UINT64の最大値ちょうど
    expect(pickMinimalType({ min: 0n, max: nearUint64Max })).toBe('UINT64');
  });
});

describe('widerOf / isNarrower — unaffected by the pickMinimalType preference change (still based on true representable magnitude)', () => {
  it('still judges INT64 as wider than UINT32 (matches real representable range, not preference order)', () => {
    expect(widerOf('UINT32', 'INT64')).toBe('INT64');
    expect(widerOf('INT64', 'UINT32')).toBe('INT64');
  });

  it('still judges UINT16 as wider than INT8 (adjacent bit-width comparison unaffected)', () => {
    expect(widerOf('INT8', 'UINT16')).toBe('UINT16');
  });

  it('isNarrower still reflects true bit-width/magnitude ordering', () => {
    expect(isNarrower('INT32', 'INT64')).toBe(true);
    expect(isNarrower('INT64', 'INT32')).toBe(false);
    expect(isNarrower('UINT32', 'INT64')).toBe(true);
  });
});
