import type { Expr } from '../parser/ast';
import { parseExpression } from '../parser/parser';
import type { ElementLookup } from '../parser/analyze';

/**
 * 式（およびそれが参照する式）が最終的に依存している「値」要素の名前を、
 * 重複なく収集する（式の参照は透過的に辿る）。コード提案画面でのライブ入力用に、
 * 実際に触れる末端のパラメータ一覧を得るために使う。
 */
export function collectLeafValueNames(formulaName: string, lookup: ElementLookup, visited: Set<string> = new Set()): Set<string> {
  const out = new Set<string>();
  walkFormula(formulaName, lookup, visited, out);
  return out;
}

function walkFormula(formulaName: string, lookup: ElementLookup, visited: Set<string>, out: Set<string>): void {
  if (visited.has(formulaName)) return;
  visited.add(formulaName);

  const el = lookup.get(formulaName);
  if (!el || el.kind !== 'formula') return;

  let ast: Expr;
  try {
    ast = parseExpression(el.expression);
  } catch {
    return;
  }
  walkExpr(ast, lookup, visited, out);
}

function walkExpr(node: Expr, lookup: ElementLookup, visited: Set<string>, out: Set<string>): void {
  switch (node.type) {
    case 'num':
    case 'const':
      return;
    case 'ident': {
      const el = lookup.get(node.name);
      if (!el) return;
      if (el.kind === 'value') out.add(node.name);
      else if (el.kind === 'formula') walkFormula(node.name, lookup, visited, out);
      return;
    }
    case 'unary':
      walkExpr(node.expr, lookup, visited, out);
      return;
    case 'binary':
      walkExpr(node.left, lookup, visited, out);
      walkExpr(node.right, lookup, visited, out);
      return;
    case 'call':
      for (const a of node.args) walkExpr(a, lookup, visited, out);
      return;
  }
}
