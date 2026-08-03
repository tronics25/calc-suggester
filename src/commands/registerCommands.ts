import * as vscode from 'vscode';
import * as fs from 'node:fs';
import { ProjectModel } from '../model/projectModel';
import { registerComponent as registerComponentOnDisk, CONFIG_DIR_NAME, ELEMENTS_FILE_NAME } from '../model/store';
import type { ElementOrUnregistered } from '../model/types';
import { ElementsTreeProvider, SORT_MODE_LABELS, type EditFieldTarget, type SortMode } from '../views/elementsTreeProvider';
import { openElementForm } from '../views/elementForm';
import { showSuggestionPanel } from '../views/suggestionPanel';
import type { BookmarkDecorationManager } from '../providers/bookmarkDecorations';
import { BookmarkCaptureController } from './bookmarkCapture';
import { editField } from './editField';
import { validateElement } from '../model/validation';

interface ElementNode {
  type: 'element';
  element: ElementOrUnregistered;
}

function asElementNode(arg: unknown): ElementNode | undefined {
  if (arg && typeof arg === 'object' && (arg as ElementNode).type === 'element') {
    return arg as ElementNode;
  }
  return undefined;
}

/** インラインメニューから起動された場合はツリーの詳細行(DetailNode)そのものが渡されるため、`edit`を取り出す。 */
function asEditFieldTarget(arg: unknown): EditFieldTarget | undefined {
  if (!arg || typeof arg !== 'object') return undefined;
  const candidate = arg as { ownerName?: unknown; field?: unknown; edit?: EditFieldTarget };
  if (typeof candidate.ownerName === 'string' && typeof candidate.field === 'string') {
    return candidate as EditFieldTarget;
  }
  if (candidate.edit && typeof candidate.edit.ownerName === 'string' && typeof candidate.edit.field === 'string') {
    return candidate.edit;
  }
  return undefined;
}

function defaultComponentId(model: ProjectModel): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return '';
  return model.resolveComponentForFile(editor.document.uri.fsPath).id;
}

export function registerCommands(
  context: vscode.ExtensionContext,
  model: ProjectModel,
  treeProvider: ElementsTreeProvider,
  decorations: BookmarkDecorationManager
): void {
  const sub = (name: string, handler: (...args: unknown[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(name, handler));
  };

  const bookmarkCapture = new BookmarkCaptureController(model, treeProvider, decorations);
  context.subscriptions.push(bookmarkCapture);

  sub('calcSuggester.refresh', () => {
    model.reload();
    treeProvider.refresh();
  });

  sub('calcSuggester.editField', (arg?: unknown) => {
    const target = asEditFieldTarget(arg);
    if (!target) return;
    void editField(model, treeProvider, target);
  });

  sub('calcSuggester.addElement', () => {
    openElementForm(
      context,
      model,
      () => treeProvider.refresh(),
      { mode: 'create', defaultComponentId: defaultComponentId(model) }
    );
  });

  sub('calcSuggester.editElement', (arg?: unknown) => {
    const node = asElementNode(arg);
    if (!node) return;
    const el = node.element;
    if (el.kind === 'unregistered') {
      openElementForm(
        context,
        model,
        () => treeProvider.refresh(),
        {
          mode: 'create',
          initialName: el.name,
          initialKind: el.originHint === 'function' ? 'function' : 'value',
          defaultComponentId: defaultComponentId(model)
        }
      );
      return;
    }
    openElementForm(context, model, () => treeProvider.refresh(), { mode: 'edit', element: el, defaultComponentId: el.componentId });
  });

  sub('calcSuggester.deleteElement', async (arg?: unknown) => {
    const node = asElementNode(arg);
    if (!node || node.element.kind === 'unregistered') return;
    const name = node.element.name;
    const referencing = model.findReferencingFormulas(name);
    if (referencing.length > 0) {
      const choice = await vscode.window.showWarningMessage(
        `'${name}' は次の式から参照されています: ${referencing.join(', ')}。削除すると参照エラーになります。削除しますか？`,
        { modal: true },
        '削除する'
      );
      if (choice !== '削除する') return;
    }
    model.deleteElement(name);
    treeProvider.refresh();
  });

  sub('calcSuggester.suggestCode', (arg?: unknown) => {
    const node = asElementNode(arg);
    if (!node || node.element.kind !== 'formula') {
      void vscode.window.showInformationMessage('コード提案は式要素に対してのみ実行できます。');
      return;
    }
    showSuggestionPanel(context, model, treeProvider, node.element.name);
  });

  sub('calcSuggester.setBookmarkAtCursor', (arg?: unknown) => {
    const node = asElementNode(arg);
    if (!node || node.element.kind === 'unregistered') return;
    // すぐにカーソル位置を読むのではなく、次にエディタ上でクリックされた位置を
    // ブックマークとして捕捉する（6.2節「エディタ上でクリックして選択する」に合わせる。FR-23c）
    bookmarkCapture.arm(node.element.name);
  });

  sub('calcSuggester.cancelBookmarkCapture', () => {
    bookmarkCapture.cancel();
  });

  sub('calcSuggester.goToBookmark', async (arg?: unknown) => {
    const node = asElementNode(arg);
    if (!node || node.element.kind === 'unregistered' || !node.element.bookmark) {
      void vscode.window.showInformationMessage('この要素にはブックマークが設定されていません。');
      return;
    }
    const bm = node.element.bookmark;
    const absPath = model.toAbsolutePath(bm.file);
    try {
      const doc = await vscode.workspace.openTextDocument(absPath);
      const editor = await vscode.window.showTextDocument(doc);
      const pos = new vscode.Position(bm.line, 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch {
      void vscode.window.showErrorMessage(`ファイルを開けませんでした: ${bm.file}`);
    }
  });

  sub('calcSuggester.registerComponent', (arg?: unknown) => {
    const uri = arg instanceof vscode.Uri ? arg : undefined;
    if (!uri) {
      void vscode.window.showErrorMessage('フォルダを右クリックして実行してください。');
      return;
    }
    registerComponentOnDisk(model.getRootDir(), uri.fsPath);
    model.reload();
    treeProvider.refresh();
    void vscode.window.showInformationMessage(`コンポーネントとして登録しました: ${uri.fsPath}`);
  });

  sub('calcSuggester.changeSortOrder', async () => {
    const modes = Object.keys(SORT_MODE_LABELS) as SortMode[];
    const picked = await vscode.window.showQuickPick(
      modes.map((m) => ({ label: SORT_MODE_LABELS[m], mode: m })),
      { placeHolder: '要素一覧の並び替え・グループ表示' }
    );
    if (picked) treeProvider.setSortMode(picked.mode);
  });

  sub('calcSuggester.exportProject', async () => {
    const uri = await vscode.window.showSaveDialog({
      filters: { JSON: ['json'] },
      defaultUri: vscode.Uri.file(`${model.getRootDir()}/calc-suggester-export.json`)
    });
    if (!uri) return;
    const data = {
      components: model.getComponents().map((c) => ({ id: c.id, elements: model.getComponentElements(c.id) })),
      settings: model.getSettings()
    };
    fs.writeFileSync(uri.fsPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    void vscode.window.showInformationMessage(`登録内容をエクスポートしました: ${uri.fsPath}`);
  });

  sub('calcSuggester.importProject', async () => {
    const uris = await vscode.window.showOpenDialog({ filters: { JSON: ['json'] }, canSelectMany: false });
    if (!uris || uris.length === 0) return;
    try {
      const text = fs.readFileSync(uris[0].fsPath, 'utf8');
      const data = JSON.parse(text) as { components: { id: string; elements: ElementOrUnregistered[] }[] };
      const skipped: string[] = [];
      for (const c of data.components) {
        const targetAbs = c.id === '' ? model.getRootDir() : `${model.getRootDir()}/${c.id}`;
        if (!fs.existsSync(`${targetAbs}/${CONFIG_DIR_NAME}/${ELEMENTS_FILE_NAME}`)) {
          registerComponentOnDisk(model.getRootDir(), targetAbs);
        }
        for (const el of c.elements) {
          if (el.kind === 'unregistered') continue;
          // 手動編集されたエクスポートファイル等、不正な内容をそのまま取り込まないよう検証する
          const error = validateElement(el);
          if (error) {
            skipped.push(`${el.name}: ${error}`);
            continue;
          }
          model.upsertElement(el);
        }
      }
      model.reload();
      treeProvider.refresh();
      if (skipped.length > 0) {
        void vscode.window.showWarningMessage(`一部の要素は内容が不正なためインポートをスキップしました:\n${skipped.join('\n')}`);
      } else {
        void vscode.window.showInformationMessage('登録内容をインポートしました。');
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`インポートに失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}
