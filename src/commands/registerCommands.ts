import * as vscode from 'vscode';
import * as fs from 'node:fs';
import { ProjectModel } from '../model/projectModel';
import { registerComponent as registerComponentOnDisk, CONFIG_DIR_NAME, ELEMENTS_FILE_NAME } from '../model/store';
import type { BlockVisibility, ElementKind, ElementOrUnregistered } from '../model/types';
import { ElementsTreeProvider, SORT_MODE_LABELS, type EditFieldTarget, type SortMode } from '../views/elementsTreeProvider';
import { openElementForm } from '../views/elementForm';
import { showSuggestionPanel } from '../views/suggestionPanel';
import type { BookmarkDecorationManager } from '../providers/bookmarkDecorations';
import { BookmarkCaptureController } from './bookmarkCapture';
import { createBookmark } from '../bookmarks/bookmarkManager';
import { findEnclosingFunctionRange, findDeclarationLines } from '../bookmarks/autoBookmark';
import { editField } from './editField';
import { isValidCIdentifier, validateElement } from '../model/validation';
import { ALL_DATA_TYPES, C_TYPE_NAMES, type DataType } from '../model/dataTypes';

interface ElementNode {
  type: 'element';
  element: ElementOrUnregistered;
}

/** ツリーの「グループ」ノード（コンポーネント行。ツリーの最上位に常に表示される）。 */
interface GroupNodeArg {
  type: 'group';
  /** コンポーネントID */
  id: string;
}

/** ツリーの「ブロック」ノード（入れ子不可）。 */
interface BlockNodeArg {
  type: 'block';
  componentId: string;
  name: string;
}

/** ツリーの「Public/Private」区画ノード。 */
interface VisibilityGroupNodeArg {
  type: 'visibilityGroup';
  componentId: string;
  blockName: string;
  visibility: BlockVisibility;
}

function asElementNode(arg: unknown): ElementNode | undefined {
  if (arg && typeof arg === 'object' && (arg as ElementNode).type === 'element') {
    return arg as ElementNode;
  }
  return undefined;
}

function asBlockNode(arg: unknown): BlockNodeArg | undefined {
  if (arg && typeof arg === 'object' && (arg as BlockNodeArg).type === 'block') {
    return arg as BlockNodeArg;
  }
  return undefined;
}

function asVisibilityGroupNode(arg: unknown): VisibilityGroupNodeArg | undefined {
  if (arg && typeof arg === 'object' && (arg as VisibilityGroupNodeArg).type === 'visibilityGroup') {
    return arg as VisibilityGroupNodeArg;
  }
  return undefined;
}

function asComponentGroupNode(arg: unknown): GroupNodeArg | undefined {
  if (arg && typeof arg === 'object' && (arg as GroupNodeArg).type === 'group') {
    return arg as GroupNodeArg;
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

/**
 * 未登録要素を登録する際の追加先（コンポーネント／コードブロックのPublic・Private）を決める。
 * 参照元の式（複数ありうる）のうち最初に見つかったものと同じコンポーネント・同じコードブロック・
 * 同じ公開範囲に追加する（式を追加した際に生まれた未登録要素は、その式のすぐそばに置いた方が自然なため）。
 */
function locationForUnregistered(
  model: ProjectModel,
  el: Extract<ElementOrUnregistered, { kind: 'unregistered' }>
): { componentId: string; blockName?: string; visibility?: BlockVisibility } {
  for (const name of el.referencedBy) {
    const referencing = model.get(name);
    if (referencing) return { componentId: referencing.componentId, blockName: referencing.blockName, visibility: referencing.visibility };
  }
  return { componentId: defaultComponentId(model) };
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

  sub('calcSuggester.addElement', async (arg?: unknown) => {
    const groupNode = asComponentGroupNode(arg);
    const visibilityGroupNode = asVisibilityGroupNode(arg);

    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(symbol-numeric) 値', description: '値域・データ型・スケールを持つ入力値', elementKind: 'value' as ElementKind },
        { label: '$(symbol-function) 式', description: '他の値・式・関数を組み合わせた計算式', elementKind: 'formula' as ElementKind },
        { label: '$(symbol-method) 関数', description: 'sin/sqrt等の算術関数、または単位変換', elementKind: 'function' as ElementKind }
      ],
      { placeHolder: '追加する要素の種別を選択してください' }
    );
    if (!picked) return;

    openElementForm(
      context,
      model,
      () => treeProvider.refresh(),
      {
        mode: 'create',
        initialKind: picked.elementKind,
        defaultComponentId: visibilityGroupNode?.componentId ?? groupNode?.id ?? defaultComponentId(model),
        defaultBlockName: visibilityGroupNode?.blockName,
        defaultVisibility: visibilityGroupNode?.visibility
      }
    );
  });

  sub('calcSuggester.addBlock', async (arg?: unknown) => {
    const groupNode = asComponentGroupNode(arg);
    const componentId = groupNode?.id ?? defaultComponentId(model);

    const name = await vscode.window.showInputBox({
      prompt: `コンポーネント "${componentId || '(プロジェクトルート)'}" 直下に作成するブロックの名前を入力してください`,
      validateInput: (v) => (isValidCIdentifier(v.trim()) ? undefined : 'C言語の識別子として有効な名前にしてください（英数字とアンダースコア、先頭は数字不可）')
    });
    if (!name) return;

    const error = model.addBlock({ name: name.trim(), componentId });
    if (error) {
      void vscode.window.showErrorMessage(error);
      return;
    }
    treeProvider.refresh();
  });

  sub('calcSuggester.deleteBlock', async (arg?: unknown) => {
    const blockNode = asBlockNode(arg);
    if (!blockNode) return;
    const choice = await vscode.window.showWarningMessage(`コードブロック "${blockNode.name}" を削除しますか？`, { modal: true }, '削除する');
    if (choice !== '削除する') return;
    const error = model.deleteBlock(blockNode.componentId, blockNode.name);
    if (error) {
      void vscode.window.showErrorMessage(error);
      return;
    }
    treeProvider.refresh();
  });

  sub('calcSuggester.editElement', (arg?: unknown) => {
    const node = asElementNode(arg);
    if (!node) return;
    const el = node.element;
    if (el.kind === 'unregistered') {
      const location = locationForUnregistered(model, el);
      openElementForm(
        context,
        model,
        () => treeProvider.refresh(),
        {
          mode: 'create',
          initialName: el.name,
          initialKind: el.originHint === 'function' ? 'function' : 'value',
          defaultComponentId: location.componentId,
          defaultBlockName: location.blockName,
          defaultVisibility: location.visibility
        }
      );
      return;
    }
    openElementForm(context, model, () => treeProvider.refresh(), { mode: 'edit', element: el, defaultComponentId: el.componentId });
  });

  // ツリーのノードではなく要素名だけを起点に編集フォームを開く（CodeLens等、ツリー外からの利用向け）。
  sub('calcSuggester.editElementByName', (name?: unknown) => {
    if (typeof name !== 'string') return;
    const el = model.get(name);
    if (!el) return;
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

  sub('calcSuggester.clearBookmark', (arg?: unknown) => {
    const node = asElementNode(arg);
    if (!node || node.element.kind === 'unregistered' || !node.element.bookmark) {
      void vscode.window.showInformationMessage('この要素にはブックマークが設定されていません。');
      return;
    }
    model.upsertElement({ ...node.element, bookmark: undefined });
    treeProvider.refresh();
    const editor = vscode.window.activeTextEditor;
    if (editor) decorations.updateDecorations(editor);
  });

  // 「コードブロック＝関数」という運用の前提を利用し、カーソル位置を含む関数本体らしき範囲を
  // 波括弧の対応関係から見積もり、選択したコードブロックの要素名が現れる宣言らしい行を
  // 自動検出してブックマークを一括設定する（厳密なC構文解析ではない簡易ヒューリスティック）。
  sub('calcSuggester.autoBookmarkInFunction', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showErrorMessage('エディタが開かれていません。C言語のファイルを開き、関数内にカーソルを置いてから実行してください。');
      return;
    }
    const document = editor.document;
    const lines = Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text);
    const range = findEnclosingFunctionRange(lines, editor.selection.active.line);
    if (!range) {
      void vscode.window.showErrorMessage(
        'カーソル位置を囲む関数の本体（波括弧）を特定できませんでした。関数の中にカーソルを置いてから実行してください。'
      );
      return;
    }

    const blockOptions = model
      .getComponents()
      .flatMap((component) =>
        model.getComponentBlocks(component.id).map((block) => ({
          label: block.name,
          description: component.id === '' ? '(プロジェクトルート)' : component.id,
          componentId: component.id,
          blockName: block.name
        }))
      );
    if (blockOptions.length === 0) {
      void vscode.window.showErrorMessage('コードブロックが登録されていません。先にコードブロックを作成し、要素を登録してください。');
      return;
    }
    const picked = await vscode.window.showQuickPick(blockOptions, {
      placeHolder: 'この関数に対応するコードブロックを選択してください'
    });
    if (!picked) return;

    const targetNames = model
      .getAllElements()
      .filter((e) => e.componentId === picked.componentId && e.blockName === picked.blockName)
      .map((e) => e.name);
    if (targetNames.length === 0) {
      void vscode.window.showInformationMessage(`コードブロック '${picked.blockName}' には要素が登録されていません。`);
      return;
    }

    const matches = findDeclarationLines(lines, range, targetNames);
    if (matches.length === 0) {
      void vscode.window.showInformationMessage('宣言らしき行を1件も検出できませんでした。');
      return;
    }

    for (const match of matches) {
      const el = model.get(match.elementName);
      if (!el) continue;
      const bookmark = createBookmark(model.getRootDir(), document.uri.fsPath, match.line, match.lineText);
      model.upsertElement({ ...el, bookmark });
    }
    treeProvider.refresh();
    decorations.updateDecorations(editor);
    void vscode.window.showInformationMessage(
      `${matches.length}件のブックマークを自動設定しました: ${matches.map((m) => m.elementName).join(', ')}`
    );
  });

  sub('calcSuggester.registerComponent', async (arg?: unknown) => {
    let uri = arg instanceof vscode.Uri ? arg : undefined;
    if (!uri) {
      // エクスプローラーでの右クリック以外（コマンドパレット、ウェルカム画面のリンク等）から
      // 実行された場合は、フォルダ選択ダイアログにフォールバックする（単にエラーで終わらせない）。
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        defaultUri: vscode.Uri.file(model.getRootDir()),
        title: 'コンポーネントとして登録するフォルダを選択'
      });
      uri = picked?.[0];
      if (!uri) return; // キャンセル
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

  sub('calcSuggester.configureTypeNames', async () => {
    const settings = model.getSettings();
    const overrides = { ...settings.typeNames };

    for (;;) {
      const picked = await vscode.window.showQuickPick(
        ALL_DATA_TYPES.map((t) => ({
          label: t,
          description: overrides[t] ?? C_TYPE_NAMES[t],
          detail: overrides[t] ? `既定値 ${C_TYPE_NAMES[t]} を上書き中（入力を空にすると既定に戻ります）` : '既定の <stdint.h> 名を使用中',
          dataType: t as DataType
        })),
        { placeHolder: '生成コードで使うC言語の型名を設定します。変更する型を選んでください（Escで終了）' }
      );
      if (!picked) break;

      const input = await vscode.window.showInputBox({
        prompt: `${picked.dataType} に対応するC言語の型名を入力してください（空欄で既定の ${C_TYPE_NAMES[picked.dataType]} に戻します）`,
        value: overrides[picked.dataType] ?? '',
        placeHolder: C_TYPE_NAMES[picked.dataType]
      });
      if (input === undefined) continue; // キャンセル: 一覧選択に戻る

      const trimmed = input.trim();
      if (trimmed === '') {
        delete overrides[picked.dataType];
      } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
        void vscode.window.showErrorMessage(`不正な型名です（C言語の識別子として使える文字のみ指定してください）: ${trimmed}`);
        continue;
      } else {
        overrides[picked.dataType] = trimmed;
      }
      model.setSettings({ ...settings, typeNames: overrides });
    }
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
