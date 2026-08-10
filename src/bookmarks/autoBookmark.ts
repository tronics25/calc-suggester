/**
 * 関数内の宣言を自動認識してブックマークを自動設定する機能（純粋ロジック部分。vscode非依存）。
 * 「コードブロック＝関数」という運用上の前提を利用し、カーソル位置を含む関数らしき本体の範囲を
 * 波括弧の対応関係から簡易的に見積もり、その範囲内で登録済み要素名が現れる宣言らしい行を探す。
 * 厳密なC構文解析（コメント・文字列リテラル内の中括弧等）は行わない、意図的にシンプルな
 * ヒューリスティックであり、複雑なコードでは誤検出・見逃しがあり得る。
 */

export interface FunctionRange {
  /** 関数本体の開始行（開き波括弧を含む行、0始まり） */
  startLine: number;
  /** 関数本体の終了行（閉じ波括弧を含む行、0始まり） */
  endLine: number;
}

const CONTROL_FLOW_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch']);

/** 行配列を1つの文字列へ連結し、各行の開始文字位置（lineStarts[i] = i行目の先頭位置）も返す。 */
function joinLines(lines: readonly string[]): { text: string; lineStarts: number[] } {
  const lineStarts: number[] = [];
  let text = '';
  for (const line of lines) {
    lineStarts.push(text.length);
    text += `${line}\n`;
  }
  return { text, lineStarts };
}

/** 文字位置(pos)が何行目に属するかを求める（lineStartsは昇順であることを前提に二分探索）。 */
function lineOfPos(lineStarts: readonly number[], pos: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= pos) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** fromPos より前で、対応の取れていない直近の波括弧ペア { ... } を波括弧のネスト深さだけで探す。 */
function findEnclosingBraces(text: string, fromPos: number): { openPos: number; closePos: number } | undefined {
  let depth = 0;
  let openPos = -1;
  for (let i = Math.min(fromPos, text.length) - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === '}') {
      depth++;
    } else if (ch === '{') {
      if (depth === 0) {
        openPos = i;
        break;
      }
      depth--;
    }
  }
  if (openPos === -1) return undefined;

  let depth2 = 1;
  let closePos = -1;
  for (let i = openPos + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      depth2++;
    } else if (ch === '}') {
      depth2--;
      if (depth2 === 0) {
        closePos = i;
        break;
      }
    }
  }
  if (closePos === -1) return undefined;
  return { openPos, closePos };
}

/**
 * openPosの"{"が、if/for/while/switch/catch等の制御構文の本体（関数本体ではない）らしいかどうかを、
 * 直前が ")" で終わっており、対応する "(" の手前の識別子が制御構文キーワードかどうかで判定する。
 */
function looksLikeControlFlowBlock(text: string, openPos: number): boolean {
  let i = openPos - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  if (i < 0 || text[i] !== ')') return false;

  let depth = 1;
  i--;
  while (i >= 0 && depth > 0) {
    if (text[i] === ')') depth++;
    else if (text[i] === '(') depth--;
    i--;
  }

  while (i >= 0 && /\s/.test(text[i])) i--;
  const end = i + 1;
  while (i >= 0 && /[A-Za-z0-9_]/.test(text[i])) i--;
  const keyword = text.slice(i + 1, end);
  return CONTROL_FLOW_KEYWORDS.has(keyword);
}

/**
 * カーソル行を含む、最も内側の「関数本体らしい」波括弧範囲を推定する。if/for/while等の
 * 制御構文のブロックは読み飛ばし、外側へ向かって探索する。見つからない場合は undefined。
 */
export function findEnclosingFunctionRange(lines: readonly string[], cursorLine: number): FunctionRange | undefined {
  const { text, lineStarts } = joinLines(lines);
  const cursorPos = lineStarts[cursorLine] ?? text.length;

  let searchFrom = cursorPos;
  const MAX_ATTEMPTS = 50;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const found = findEnclosingBraces(text, searchFrom);
    if (!found) return undefined;
    if (!looksLikeControlFlowBlock(text, found.openPos)) {
      return { startLine: lineOfPos(lineStarts, found.openPos), endLine: lineOfPos(lineStarts, found.closePos) };
    }
    searchFrom = found.openPos;
  }
  return undefined;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface AutoBookmarkMatch {
  elementName: string;
  line: number;
  lineText: string;
}

/**
 * 指定した行範囲内で、各要素名が変数宣言らしき行に現れている箇所を検出する。
 * 宣言らしい行の簡易判定: 行全体（末尾のコメントは除く）が「型らしきトークン列 + 対象名 +
 * （省略可）= 初期化式 + ;」という形に一致すること。この形に厳密に一致させることで、
 * 関数呼び出しの引数（例: `do_something(hello);`）等を宣言と誤認しないようにする。
 * 同じ名前が範囲内に複数回現れる場合は、最初に見つかったものを採用する。
 */
export function findDeclarationLines(
  lines: readonly string[],
  range: FunctionRange,
  elementNames: readonly string[]
): AutoBookmarkMatch[] {
  const matches: AutoBookmarkMatch[] = [];
  for (const name of elementNames) {
    const declPattern = new RegExp(`^[A-Za-z_][\\w\\s*]*?\\b${escapeRegExp(name)}\\b\\s*(=[^;]*)?;$`);
    for (let i = range.startLine; i <= range.endLine && i < lines.length; i++) {
      const lineText = lines[i];
      const trimmed = lineText.replace(/\/\/.*$/, '').trim();
      if (!declPattern.test(trimmed)) continue;
      matches.push({ elementName: name, line: i, lineText });
      break;
    }
  }
  return matches;
}
