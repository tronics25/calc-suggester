import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { Element } from '../model/types';
import { effectiveAssumedValue } from '../model/types';
import { toPosix } from '../model/store';
import { reresolveBookmark } from '../bookmarks/bookmarkManager';
import { evaluateFormula } from '../eval/evaluate';
import { formatPreviewNumber } from '../util/format';
import * as path from 'node:path';

function describeElement(el: Element, model: ProjectModel): string {
  if (el.kind === 'value') {
    const current = effectiveAssumedValue(el);
    return (
      `**${el.name}**（値）\n\n` +
      `単位: ${el.unit ?? '(無次元)'} ／ 値域: ${el.range.min}〜${el.range.max} ／ 型: ${el.dataType} ／ スケール: ${el.scale}\n\n` +
      `現在の想定値: **${formatPreviewNumber(current)}**${el.assumedValue === undefined ? '（未設定、値域の中央値）' : ''}`
    );
  }
  if (el.kind === 'formula') {
    let previewLine: string;
    try {
      const value = evaluateFormula(el.name, model);
      previewLine = Number.isFinite(value) ? `計算結果プレビュー（想定値ベース）: **${formatPreviewNumber(value)}**` : '計算結果プレビュー: 計算できません（NaN/Infinity）';
    } catch (e) {
      previewLine = `計算結果プレビュー: 計算できません（${e instanceof Error ? e.message : String(e)}）`;
    }
    return (
      `**${el.name}**（式）\n\n` +
      `計算式: \`${el.expression}\`\n\n` +
      `要求精度: 小数第${el.requiredPrecision}位 ／ 希望データ型: ${el.preferredDataType}\n\n` +
      previewLine
    );
  }
  return `**${el.name}**（関数: ${el.mathFunction}）\n\n引数: ${el.argType} ／ 戻り値: ${el.returnType}`;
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
      const option: vscode.DecorationOptions = { range, hoverMessage: new vscode.MarkdownString(describeElement(el, this.model)) };
      if (el.bookmark.resolved) resolvedRanges.push(option);
      else unresolvedRanges.push(option);
    }

    editor.setDecorations(this.resolvedDecoration, resolvedRanges);
    editor.setDecorations(this.unresolvedDecoration, unresolvedRanges);
  }
}
