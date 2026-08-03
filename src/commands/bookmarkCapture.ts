import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { ElementsTreeProvider } from '../views/elementsTreeProvider';
import type { BookmarkDecorationManager } from '../providers/bookmarkDecorations';
import { createBookmark } from '../bookmarks/bookmarkManager';

/**
 * 「要素を選んでからエディタ上の該当箇所をクリックする」という6.2節の一手の操作感に近づけるため、
 * コマンド実行後は即座にカーソル位置を読むのではなく、次にエディタ上でマウスクリックされた
 * 位置を待ち受けて、それをブックマークとして記録する（FR-23c）。
 */
export class BookmarkCaptureController implements vscode.Disposable {
  private pendingElementName: string | undefined;
  private selectionListener: vscode.Disposable | undefined;
  private statusBarItem: vscode.StatusBarItem | undefined;

  constructor(
    private readonly model: ProjectModel,
    private readonly treeProvider: ElementsTreeProvider,
    private readonly decorations: BookmarkDecorationManager
  ) {}

  dispose(): void {
    this.cancel();
  }

  /** 指定した要素について、次のエディタ上でのクリックをブックマーク位置として捕捉する。 */
  arm(elementName: string): void {
    this.cancel();
    this.pendingElementName = elementName;

    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    this.statusBarItem.text = `$(bookmark) 「${elementName}」のブックマーク位置をエディタ上でクリックしてください（クリックでキャンセル）`;
    this.statusBarItem.command = 'calcSuggester.cancelBookmarkCapture';
    this.statusBarItem.show();

    this.selectionListener = vscode.window.onDidChangeTextEditorSelection((e) => {
      // マウスクリックによる選択変更のみを対象とする（キーボード移動やコマンドによる変化は無視）
      if (e.kind !== vscode.TextEditorSelectionChangeKind.Mouse) return;
      this.capture(e.textEditor);
    });
  }

  cancel(): void {
    this.pendingElementName = undefined;
    this.selectionListener?.dispose();
    this.selectionListener = undefined;
    this.statusBarItem?.dispose();
    this.statusBarItem = undefined;
  }

  private capture(editor: vscode.TextEditor): void {
    const elementName = this.pendingElementName;
    if (!elementName) return;

    const el = this.model.get(elementName);
    if (!el) {
      this.cancel();
      return;
    }

    const line = editor.selection.active.line;
    const lineText = editor.document.lineAt(line).text;
    const bookmark = createBookmark(this.model.getRootDir(), editor.document.uri.fsPath, line, lineText);
    this.model.upsertElement({ ...el, bookmark });
    this.treeProvider.refresh();
    this.decorations.updateDecorations(editor);
    void vscode.window.showInformationMessage(`「${elementName}」にブックマークを設定しました: ${bookmark.file}:${line + 1}`);

    this.cancel();
  }
}
