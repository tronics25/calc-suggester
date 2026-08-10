import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { Element } from '../model/types';
import { effectiveAssumedValue } from '../model/types';
import { toPosix } from '../model/store';
import { evaluateFormula } from '../eval/evaluate';
import { formatPreviewNumber } from '../util/format';
import * as path from 'node:path';

/** ホバー不要で常に見えるCodeLensの1行分の要約（想定値・計算結果プレビューを含む）。 */
function summarizeForCodeLens(el: Element, model: ProjectModel): string {
  if (el.kind === 'value') {
    const current = effectiveAssumedValue(el);
    return `🔖 ${el.name} = ${formatPreviewNumber(current)}${el.unit ? ` ${el.unit}` : ''}`;
  }
  if (el.kind === 'formula') {
    try {
      const value = evaluateFormula(el.name, model);
      return Number.isFinite(value) ? `🔖 ${el.name} = ${formatPreviewNumber(value)}` : `🔖 ${el.name}（計算不可）`;
    } catch {
      return `🔖 ${el.name}（計算不可）`;
    }
  }
  return `🔖 ${el.name}（関数: ${el.mathFunction}）`;
}

/**
 * ブックマークが設定された行の直前に、ホバー不要で常時見える形の要約をCodeLensとして表示する
 * （FR-25a: インライン表示。ガターアイコン・ホバー詳細（bookmarkDecorations.ts）を補完する）。
 * クリックすると、その要素の編集フォームを開く。
 */
export class BookmarkCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  constructor(private readonly model: ProjectModel) {}

  /** 登録内容の変更等でCodeLensの再取得を促す。 */
  refresh(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const relFile = toPosix(path.relative(this.model.getRootDir(), document.uri.fsPath));
    const lenses: vscode.CodeLens[] = [];

    for (const el of this.model.getAllElements()) {
      if (!el.bookmark || el.bookmark.file !== relFile) continue;
      const line = Math.max(0, Math.min(el.bookmark.line, document.lineCount - 1));
      const range = new vscode.Range(line, 0, line, 0);
      const title = el.bookmark.resolved ? summarizeForCodeLens(el, this.model) : `⚠ ${el.name}（ブックマーク未解決）`;
      lenses.push(
        new vscode.CodeLens(range, {
          title,
          command: 'calcSuggester.editElementByName',
          arguments: [el.name],
          tooltip: `'${el.name}' の登録内容を編集`
        })
      );
    }
    return lenses;
  }
}
