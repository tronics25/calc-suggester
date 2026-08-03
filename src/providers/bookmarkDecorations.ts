import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { Element } from '../model/types';
import { toPosix } from '../model/store';
import { reresolveBookmark } from '../bookmarks/bookmarkManager';
import * as path from 'node:path';

function describeElement(el: Element): string {
  if (el.kind === 'value') {
    return `**${el.name}**（値）\n\n単位: ${el.unit ?? '(無次元)'} ／ 値域: ${el.range.min}〜${el.range.max} ／ 型: ${el.dataType} ／ スケール: ${el.scale}`;
  }
  if (el.kind === 'formula') {
    return `**${el.name}**（式）\n\n計算式: \`${el.expression}\`\n\n要求精度: 小数第${el.requiredPrecision}位 ／ 希望データ型: ${el.preferredDataType}`;
  }
  return `**${el.name}**（関数: ${el.mathFunction}）\n\n引数: ${el.argType} ／ 戻り値: ${el.returnType} ／ 精度: ${el.precision}`;
}

/**
 * ブックマークが設定された行にガターアイコン・ホバー情報を表示する（FR-25a）。
 * ドキュメント変更時にはブックマークの自動補正（FR-23f/g）も行う。
 */
export class BookmarkDecorationManager {
  private readonly resolvedDecoration: vscode.TextEditorDecorationType;
  private readonly unresolvedDecoration: vscode.TextEditorDecorationType;

  constructor(
    private readonly model: ProjectModel,
    extensionUri: vscode.Uri
  ) {
    this.resolvedDecoration = vscode.window.createTextEditorDecorationType({
      gutterIconPath: vscode.Uri.joinPath(extensionUri, 'resources', 'bookmark-resolved.svg'),
      gutterIconSize: 'contain',
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.infoForeground')
    });
    this.unresolvedDecoration = vscode.window.createTextEditorDecorationType({
      gutterIconPath: vscode.Uri.joinPath(extensionUri, 'resources', 'bookmark-unresolved.svg'),
      gutterIconSize: 'contain',
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.warningForeground')
    });
  }

  dispose(): void {
    this.resolvedDecoration.dispose();
    this.unresolvedDecoration.dispose();
  }

  /** 対象ファイルのブックマークをドキュメント内容と突き合わせ、必要なら自動補正する。変更があれば true を返す。 */
  reresolveForDocument(document: vscode.TextDocument): boolean {
    const relFile = toPosix(path.relative(this.model.getRootDir(), document.uri.fsPath));
    const lines = Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text);
    let changed = false;

    for (const el of this.model.getAllElements()) {
      if (!el.bookmark || el.bookmark.file !== relFile) continue;
      const updated = reresolveBookmark(lines, el.bookmark);
      if (updated.line !== el.bookmark.line || updated.resolved !== el.bookmark.resolved) {
        this.model.upsertElement({ ...el, bookmark: updated });
        changed = true;
      }
    }
    return changed;
  }

  updateDecorations(editor: vscode.TextEditor): void {
    const relFile = toPosix(path.relative(this.model.getRootDir(), editor.document.uri.fsPath));
    const resolvedRanges: vscode.DecorationOptions[] = [];
    const unresolvedRanges: vscode.DecorationOptions[] = [];

    for (const el of this.model.getAllElements()) {
      if (!el.bookmark || el.bookmark.file !== relFile) continue;
      const line = Math.max(0, Math.min(el.bookmark.line, editor.document.lineCount - 1));
      const range = new vscode.Range(line, 0, line, 0);
      const option: vscode.DecorationOptions = { range, hoverMessage: new vscode.MarkdownString(describeElement(el)) };
      if (el.bookmark.resolved) resolvedRanges.push(option);
      else unresolvedRanges.push(option);
    }

    editor.setDecorations(this.resolvedDecoration, resolvedRanges);
    editor.setDecorations(this.unresolvedDecoration, unresolvedRanges);
  }
}
