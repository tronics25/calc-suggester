import { tokenize, type Token, type TokenType } from './lexer';
import type { BinaryOp, Expr } from './ast';

export class ParseError extends Error {
  constructor(
    message: string,
    public readonly pos: number
  ) {
    super(message);
  }
}

const CONSTANT_NAMES = new Set(['PI']);

/**
 * `x^2` のような、べき乗記法（要件定義書6.1節の例: `sqrt(x^2 + y^2)`）を、
 * 0以上の整数リテラル指数に限り乗算の繰り返しへ展開する。C言語には冪乗演算子が無いため、
 * 生成コードでは x*x のような形にする必要があり、`^` を（C言語のようにビットXORとしてではなく）
 * べき乗として解釈する。`x^0.5` は `sqrt(x)` 呼び出しへ自動的に置き換える。
 * それ以外の非負整数・0.5以外の指数はエラーとする。
 */
function expandPower(base: Expr, exponent: Expr, pos: number): Expr {
  if (exponent.type === 'num' && exponent.value === 0.5) {
    return { type: 'call', name: 'sqrt', args: [base], pos };
  }
  if (exponent.type !== 'num' || !Number.isInteger(exponent.value) || exponent.value < 0) {
    throw new ParseError(
      '^ （べき乗）は0以上の整数リテラル、または0.5（sqrtへ自動変換）の指数のみサポートしています（例: x^2, x^3, x^0.5）',
      pos
    );
  }
  const n = exponent.value;
  if (n === 0) return { type: 'num', value: 1, pos };
  let result = base;
  for (let i = 1; i < n; i++) {
    result = { type: 'binary', op: '*', left: result, right: base, pos };
  }
  return result;
}

/**
 * 再帰下降パーサ。対応範囲: 四則演算・剰余・ビット演算(& | ~ << >>)・べき乗(^、非負整数指数のみ)・
 * 関数呼び出し・円周率定数(PI)・識別子・数値リテラル・括弧。条件分岐等は対象外（8章の前提）。
 * 優先順位（低→高）: | , & , << >> , + - , * / % , 単項 , べき乗 , 呼び出し/括弧
 */
export class Parser {
  private tokens: Token[];
  private index = 0;

  constructor(source: string) {
    this.tokens = tokenize(source);
  }

  static parse(source: string): Expr {
    const parser = new Parser(source);
    const expr = parser.parseExpression();
    parser.expect('EOF');
    return expr;
  }

  private peek(): Token {
    return this.tokens[this.index];
  }

  private advance(): Token {
    const t = this.tokens[this.index];
    if (t.type !== 'EOF') this.index++;
    return t;
  }

  private check(type: TokenType): boolean {
    return this.peek().type === type;
  }

  private match(type: TokenType): Token | undefined {
    if (this.check(type)) return this.advance();
    return undefined;
  }

  private expect(type: TokenType): Token {
    const t = this.peek();
    if (t.type !== type) {
      throw new ParseError(`'${type}' が必要ですが '${t.text || 'EOF'}' が見つかりました`, t.pos);
    }
    return this.advance();
  }

  parseExpression(): Expr {
    return this.parseBitOr();
  }

  private parseBinaryLevel(next: () => Expr, ops: Partial<Record<TokenType, BinaryOp>>): Expr {
    let left = next();
    for (;;) {
      const t = this.peek();
      const op = ops[t.type];
      if (!op) return left;
      const pos = t.pos;
      this.advance();
      const right = next();
      left = { type: 'binary', op, left, right, pos };
    }
  }

  private parseBitOr(): Expr {
    return this.parseBinaryLevel(() => this.parseBitAnd(), { PIPE: '|' });
  }

  private parseBitAnd(): Expr {
    return this.parseBinaryLevel(() => this.parseShift(), { AMP: '&' });
  }

  private parseShift(): Expr {
    return this.parseBinaryLevel(() => this.parseAdditive(), { SHL: '<<', SHR: '>>' });
  }

  private parseAdditive(): Expr {
    return this.parseBinaryLevel(() => this.parseMultiplicative(), { PLUS: '+', MINUS: '-' });
  }

  private parseMultiplicative(): Expr {
    return this.parseBinaryLevel(() => this.parseUnary(), { STAR: '*', SLASH: '/', PERCENT: '%' });
  }

  private parseUnary(): Expr {
    const t = this.peek();
    if (t.type === 'MINUS' || t.type === 'PLUS' || t.type === 'TILDE') {
      this.advance();
      const expr = this.parseUnary();
      return { type: 'unary', op: t.text as '-' | '+' | '~', expr, pos: t.pos };
    }
    return this.parsePower();
  }

  /** べき乗（非負整数リテラル指数のみ）は単項演算子より強く結合する（例: -x^2 は -(x^2)）。 */
  private parsePower(): Expr {
    let base = this.parsePrimary();
    while (this.check('CARET')) {
      const t = this.advance();
      const exponent = this.parsePrimary();
      base = expandPower(base, exponent, t.pos);
    }
    return base;
  }

  private parsePrimary(): Expr {
    const t = this.peek();

    if (t.type === 'NUMBER') {
      this.advance();
      return { type: 'num', value: Number(t.text), pos: t.pos };
    }

    // `|x|` 絶対値記法。式の開始位置に現れる '|' はビットOR演算子ではなく絶対値の開き括弧として扱う。
    // 中身は parseExpression() ではなく、ビットOR('|')を含まない1段階上の優先順位から
    // パースする。そうしないと、閉じる '|' が中の式のビットOR演算子として誤って消費されてしまう
    // （曖昧さを避けるため、絶対値の中で裸のビットORを書きたい場合は明示的に括弧で囲む: |(a | b)|）。
    if (t.type === 'PIPE') {
      this.advance();
      const inner = this.parseBitAnd();
      this.expect('PIPE');
      return { type: 'call', name: 'abs', args: [inner], pos: t.pos };
    }

    if (t.type === 'LPAREN') {
      this.advance();
      const expr = this.parseExpression();
      this.expect('RPAREN');
      return expr;
    }

    if (t.type === 'IDENT') {
      this.advance();
      if (this.check('LPAREN')) {
        this.advance();
        const args: Expr[] = [];
        if (!this.check('RPAREN')) {
          args.push(this.parseExpression());
          while (this.match('COMMA')) {
            args.push(this.parseExpression());
          }
        }
        this.expect('RPAREN');
        return { type: 'call', name: t.text, args, pos: t.pos };
      }
      if (CONSTANT_NAMES.has(t.text)) {
        return { type: 'const', name: 'PI', pos: t.pos };
      }
      return { type: 'ident', name: t.text, pos: t.pos };
    }

    throw new ParseError(`式が必要ですが '${t.text || 'EOF'}' が見つかりました`, t.pos);
  }
}

export function parseExpression(source: string): Expr {
  return Parser.parse(source);
}
