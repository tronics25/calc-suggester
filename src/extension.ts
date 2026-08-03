import * as vscode from 'vscode';
import { ProjectModel } from './model/projectModel';
import { ElementsTreeProvider } from './views/elementsTreeProvider';
import { BookmarkDecorationManager } from './providers/bookmarkDecorations';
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
    })
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/.calc-suggest/**');
  const onConfigChanged = () => {
    model.reload();
    treeProvider.refresh();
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
