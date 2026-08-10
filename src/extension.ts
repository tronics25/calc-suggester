import * as vscode from 'vscode';
import { ProjectModel } from './model/projectModel';
import { ElementsTreeProvider } from './views/elementsTreeProvider';
import { BookmarkDecorationManager } from './providers/bookmarkDecorations';
import { BookmarkCodeLensProvider } from './providers/bookmarkCodeLens';
import { registerCommands } from './commands/registerCommands';

export function activate(context: vscode.ExtensionContext): void {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    // ワークスペースが開かれていない場合は何もしない（要素の保存先を決定できないため）
    return;
  }
  const rootDir = folder.uri.fsPath;

  const model = new ProjectModel(rootDir);
  const treeProvider = new ElementsTreeProvider(model);
  const decorations = new BookmarkDecorationManager(model, context.extensionUri);
  context.subscriptions.push(decorations);

  const codeLensProvider = new BookmarkCodeLensProvider(model);
  context.subscriptions.push(vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider));
  // 要素一覧が更新される（登録内容の変更、コード提案の挿入等）たびにCodeLensの内容
  // （想定値・計算結果プレビュー）も更新されるようにする。
  context.subscriptions.push(treeProvider.onDidChangeTreeData(() => codeLensProvider.refresh()));

  context.subscriptions.push(vscode.window.registerTreeDataProvider('calcSuggester.elements', treeProvider));

  registerCommands(context, model, treeProvider, decorations);

  const refreshActiveEditorDecorations = () => {
    const editor = vscode.window.activeTextEditor;
    if (editor) decorations.updateDecorations(editor);
  };

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => refreshActiveEditorDecorations()),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      // ブックマークの自動補正（FR-23f/g）: 保存時に記録済みアンカーと突き合わせて行番号を補正する
      const changed = decorations.reresolveForDocument(doc);
      if (changed) treeProvider.refresh();
      refreshActiveEditorDecorations();
      codeLensProvider.refresh();
    })
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/.calc-suggest/**');
  const onConfigChanged = () => {
    model.reload();
    treeProvider.refresh(); // onDidChangeTreeData経由でcodeLensProvider.refresh()も連動する
    refreshActiveEditorDecorations();
  };
  watcher.onDidChange(onConfigChanged);
  watcher.onDidCreate(onConfigChanged);
  watcher.onDidDelete(onConfigChanged);
  context.subscriptions.push(watcher);

  refreshActiveEditorDecorations();
}

export function deactivate(): void {
  // no-op（VSCodeがリソース(context.subscriptions)を自動的に破棄する）
}
