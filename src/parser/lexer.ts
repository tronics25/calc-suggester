export type TokenType =
  | 'NUMBER'
  | 'IDENT'
  | 'LPAREN'
  | 'RPAREN'
  | 'COMMA'
  | 'PLUS'
  | 'MINUS'
  | 'STAR'
  | 'SLASH'
  | 'PERCENT'
  | 'AMP'
  | 'PIPE'
  | 'CARET'
  | 'TILDE'
  | 'SHL'
  | 'SHR'
  | 'EOF';

export interface Token {
  type: TokenType;
  text: string;
  pos: number;
}

export class LexError extends Error {
  constructor(
    message: string,
    public readonly pos: number
  ) {
    super(message);
  }
}

const NUMBER_RE = /^(\d+\.\d+([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?|\d+([eE][+-]?\d+)?)/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    const rest = source.slice(i);

    const numMatch = NUMBER_RE.exec(rest);
    if (numMatch) {
      tokens.push({ type: 'NUMBER', text: numMatch[0], pos: i });
      i += numMatch[0].length;
      continue;
    }

    const identMatch = IDENT_RE.exec(rest);
    if (identMatch) {
      tokens.push({ type: 'IDENT', text: identMatch[0], pos: i });
      i += identMatch[0].length;
      continue;
    }

    if (ch === '<' && source[i + 1] === '<') {
      tokens.push({ type: 'SHL', text: '<<', pos: i });
      i += 2;
      continue;
    }
    if (ch === '>' && source[i + 1] === '>') {
      tokens.push({ type: 'SHR', text: '>>', pos: i });
      i += 2;
      continue;
    }

    const single: Partial<Record<string, TokenType>> = {
      '(': 'LPAREN',
      ')': 'RPAREN',
      ',': 'COMMA',
      '+': 'PLUS',
      '-': 'MINUS',
      '*': 'STAR',
      '/': 'SLASH',
      '%': 'PERCENT',
      '&': 'AMP',
      '|': 'PIPE',
      '^': 'CARET',
      '~': 'TILDE'
    };
    const type = single[ch];
    if (type) {
      tokens.push({ type, text: ch, pos: i });
      i++;
      continue;
    }

    throw new LexError(`不明な文字です: '${ch}'`, i);
  }

  tokens.push({ type: 'EOF', text: '', pos: n });
  return tokens;
}
