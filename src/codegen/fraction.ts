function bigAbs(x: bigint): bigint {
  return x < 0n ? -x : x;
}

export function bigGcd(a: bigint, b: bigint): bigint {
  a = bigAbs(a);
  b = bigAbs(b);
  while (b) {
    [a, b] = [b, a % b];
  }
  return a === 0n ? 1n : a;
}

/**
 * 正確な有理数としてのスケール係数表現。浮動小数点誤差を避けるため、
 * スケールの掛け合わせ・約分（GCD）は常にbigintの厳密計算で行う（FR-17a）。
 */
export class Fraction {
  readonly num: bigint;
  readonly den: bigint;

  private constructor(num: bigint, den: bigint) {
    if (den === 0n) throw new Error('分母が0の分数は生成できません');
    if (den < 0n) {
      num = -num;
      den = -den;
    }
    const g = bigGcd(num, den);
    this.num = g === 0n ? num : num / g;
    this.den = g === 0n ? den : den / g;
  }

  static of(num: bigint | number, den: bigint | number = 1): Fraction {
    return new Fraction(BigInt(num), BigInt(den));
  }

  /**
   * 実数を指定桁数（既定12桁）の小数として丸め、分数化する。
   * 無理数由来のスケール（degree⇔radian変換係数等）もこの近似で表現する。
   * 桁数は要求精度(小数点以下の桁数)より十分大きくとることを前提とする。
   */
  static fromReal(value: number, precisionDigits = 12): Fraction {
    if (!Number.isFinite(value)) throw new Error(`有限の数値ではありません: ${value}`);
    if (Number.isInteger(value)) return Fraction.of(value);
    const den = Math.pow(10, precisionDigits);
    const num = Math.round(value * den);
    return Fraction.of(BigInt(num), BigInt(den));
  }

  mul(other: Fraction): Fraction {
    return new Fraction(this.num * other.num, this.den * other.den);
  }

  div(other: Fraction): Fraction {
    return new Fraction(this.num * other.den, this.den * other.num);
  }

  equals(other: Fraction): boolean {
    return this.num === other.num && this.den === other.den;
  }

  /** -1: this<other, 0: 等しい, 1: this>other */
  compare(other: Fraction): number {
    const l = this.num * other.den;
    const r = other.num * this.den;
    if (l < r) return -1;
    if (l > r) return 1;
    return 0;
  }

  toNumber(): number {
    return Number(this.num) / Number(this.den);
  }

  toString(): string {
    return this.den === 1n ? `${this.num}` : `${this.num}/${this.den}`;
  }

  static parse(s: string): Fraction {
    const [n, d] = s.split('/');
    return Fraction.of(BigInt(n), d ? BigInt(d) : 1n);
  }
}

/** 2つのスケールの安全な公倍数を求める（加減算のスケール整合 FR-17a）。整数同士なら真のLCM、それ以外は積を使う。 */
export function lcmFraction(a: Fraction, b: Fraction): Fraction {
  if (a.den === 1n && b.den === 1n) {
    const g = bigGcd(a.num, b.num);
    return Fraction.of((a.num / g) * b.num);
  }
  return a.mul(b);
}
