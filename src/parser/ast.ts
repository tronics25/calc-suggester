export type BinaryOp = '+' | '-' | '*' | '/' | '%' | '&' | '|' | '<<' | '>>';
export type UnaryOp = '-' | '+' | '~';

export type Expr =
  | { type: 'num'; value: number; pos: number }
  | { type: 'const'; name: 'PI'; pos: number }
  | { type: 'ident'; name: string; pos: number }
  | { type: 'unary'; op: UnaryOp; expr: Expr; pos: number }
  | { type: 'binary'; op: BinaryOp; left: Expr; right: Expr; pos: number }
  | { type: 'call'; name: string; args: Expr[]; pos: number };
