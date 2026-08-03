import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { Element, ElementOrUnregistered, FormulaElement, UnregisteredElement } from '../model/types';
import { effectiveAssumedValue } from '../model/types';
import type { DataType } from '../model/dataTypes';
import { parseExpression, ParseError } from '../parser/parser';
import { analyzeExpr } from '../parser/analyze';
import { generateCode } from '../codegen/generate';

export type SortMode = 'name' | 'component' | 'bookmark' | 'file';

export const SORT_MODE_LABELS: Record<SortMode, string> = {
  name: '要素名順',
  component: 'コンポーネント別',
  bookmark: 'ブックマーク位置順',
  file: 'ファイル別'
};

interface ElementNode {
  type: 'element';
  element: ElementOrUnregistered;
}
interface GroupNode {
  type: 'group';
  id: string;
  label: string;
  elements: ElementOrUnregistered[];
}
/** クリックでその項目だけを直接編集できる詳細行の対象フィールド。 */
export type EditableField =
  | 'unit'
  | 'rangeMin'
  | 'rangeMax'
  | 'dataType'
  | 'scale'
  | 'assumedValue'
  | 'expression'
  | 'requiredPrecision'
  | 'preferredDataType'
  | 'mathFunction'
  | 'argType'
  | 'argUnit'
  | 'argScale'
  | 'argRangeMin'
  | 'argRangeMax'
  | 'returnType'
  | 'returnUnit'
  | 'returnScale'
  | 'precision';

export interface EditFieldTarget {
  ownerName: string;
  field: EditableField;
}

interface DetailNode {
  type: 'detail';
  label: string;
  description?: string;
  /** 設定されている場合、この行をクリックするとそのフィールドだけを直接編集できる */
  edit?: EditFieldTarget;
  /** 真の場合、警告アイコン（！）付きで表示する */
  warning?: boolean;
  /** 真の場合、「未確認」を示す控えめなアイコン（？）付きで表示する（warningとは排他） */
  unchecked?: boolean;
  /** 編集不可の行にも補足説明を出したい場合のツールチップ */
  tooltip?: string;
}
interface RefNode {
  type: 'ref';
  refName: string;
}

type Node = ElementNode | GroupNode | DetailNode | RefNode;

/** 希望データ型のオーバーフロー事前チェックの結果。「問題なし」と「判定できない」を区別する。 */
type FormulaTypeCheck =
  | { status: 'ok' }
  | { status: 'diff'; preferred: DataType; actual: DataType }
  | { status: 'unchecked'; reason: string };

const UNASSIGNED_GROUP_ID = '__unassigned__';

function statusOf(el: ElementOrUnregistered): string {
  if (el.kind === 'unregistered') return '未登録';
  if (el.kind !== 'formula') return '';
  if (!el.generationState) return '未提案';
  return el.generationState.status === 'inserted' ? '挿入済み' : '提案済み';
}

/** 単位が登録されている場合、要素名[単位]の形式で表示する。 */
function elementLabel(el: ElementOrUnregistered): string {
  if ((el.kind === 'value' || el.kind === 'formula') && el.unit) {
    return `${el.name}[${el.unit}]`;
  }
  return el.name;
}

function iconFor(el: ElementOrUnregistered): vscode.ThemeIcon {
  switch (el.kind) {
    case 'value':
      return new vscode.ThemeIcon('symbol-numeric');
    case 'formula':
      return new vscode.ThemeIcon('symbol-function');
    case 'function':
      return new vscode.ThemeIcon('symbol-method');
    case 'unregistered':
      return new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
  }
}

export class ElementsTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<Node | undefined | void>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private sortMode: SortMode = 'component';

  constructor(private readonly model: ProjectModel) {}

  refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  setSortMode(mode: SortMode): void {
    this.sortMode = mode;
    this.refresh();
  }

  getSortMode(): SortMode {
    return this.sortMode;
  }

  /**
   * 未登録要素をコンポーネント別表示でどこに置くか決める。参照元の式（複数ありうる）のうち
   * 最初に見つかったもののコンポーネントを使う。未登録要素自体は componentId を持たず、
   * 何も考えなければ常にルートに表示されてしまい、参照している式（非ルートかもしれない）から
   * 遠く離れて見えてしまうため。
   */
  private unregisteredComponentId(u: UnregisteredElement): string {
    for (const name of u.referencedBy) {
      const referencing = this.model.get(name);
      if (referencing) return referencing.componentId;
    }
    return '';
  }

  /**
   * 現在の登録内容で、式要素の希望データ型がオーバーフローを回避できるかを事前に確認する
   * （「コードを提案」を実行しなくても一覧上で分かるようにする）。
   * 未登録要素が残っている・参照先の式がまだ提案されていない等の理由で判定できない場合と、
   * 実際にオーバーフローする場合を区別する（前者は「問題なし」ではなく「未確認」）。
   */
  private getFormulaTypeCheck(el: FormulaElement): FormulaTypeCheck {
    try {
      const result = generateCode(el.name, this.model);
      if (result.status === 'ok') {
        return result.typeDiff ? { status: 'diff', ...result.typeDiff } : { status: 'ok' };
      }
      return { status: 'unchecked', reason: result.message };
    } catch (e) {
      return { status: 'unchecked', reason: e instanceof Error ? e.message : String(e) };
    }
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === 'group') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = 'group';
      item.iconPath = new vscode.ThemeIcon('folder');
      return item;
    }
    if (node.type === 'detail') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.description = node.description;
      if (node.warning) {
        item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
      } else if (node.unchecked) {
        item.iconPath = new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('descriptionForeground'));
      }
      if (node.edit) {
        item.contextValue = 'editableDetail';
        const prefix = node.tooltip ? `${node.tooltip}\n` : node.warning ? `${node.description ?? ''}\n` : '';
        item.tooltip = `${prefix}鉛筆アイコンをクリックしてこの項目だけを編集`;
        // 行自体はクリック不可のまま（誤操作防止）。編集は右側の鉛筆アイコン(インラインボタン)から行う。
      } else {
        item.contextValue = 'detail';
        if (node.tooltip) item.tooltip = node.tooltip;
      }
      return item;
    }
    if (node.type === 'ref') {
      const el = this.model.get(node.refName);
      const label = el ? elementLabel(el) : node.refName;
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      item.description = el ? `参照 (${el.kind})` : '参照 (未登録)';
      item.iconPath = el ? iconFor(el) : new vscode.ThemeIcon('warning');
      item.contextValue = 'ref';
      return item;
    }

    const el = node.element;
    const item = new vscode.TreeItem(elementLabel(el), vscode.TreeItemCollapsibleState.Collapsed);
    item.iconPath = iconFor(el);
    item.contextValue = `element-${el.kind}`;
    if (el.kind === 'unregistered') {
      item.description = `！未登録 (候補: ${el.originHint === 'function' ? '関数' : '値/式'})`;
    } else {
      const parts = [statusOf(el)];
      // コンポーネント別グループ表示ではグループ自体が所属を示すため、二重表示を避ける（FR-32）
      if (this.sortMode !== 'component') {
        parts.push(el.componentId === '' ? '(ルート)' : el.componentId);
      }
      if (el.kind === 'formula') {
        const check = this.getFormulaTypeCheck(el);
        if (check.status === 'diff') {
          item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
          item.tooltip = `希望データ型 ${check.preferred} ではオーバーフローを回避できず、${check.actual} への拡大が必要です（FR-18a）`;
          parts.push(`！${check.preferred}→${check.actual}`);
        } else if (check.status === 'unchecked') {
          item.tooltip = `希望データ型がオーバーフローを回避できるか未確認です: ${check.reason}`;
          parts.push('？型未確認');
        }
      }
      item.description = parts.filter(Boolean).join(' · ');
    }
    return item;
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.getRootNodes();
    if (node.type === 'group') {
      return node.elements.map((element) => ({ type: 'element', element }));
    }
    if (node.type === 'element') {
      return this.getDetailNodes(node.element);
    }
    return [];
  }

  private getRootNodes(): Node[] {
    const all = this.model.getAllAsList();

    switch (this.sortMode) {
      case 'name':
        return [...all].sort((a, b) => a.name.localeCompare(b.name)).map((element) => ({ type: 'element', element }));

      case 'component': {
        const groups = new Map<string, ElementOrUnregistered[]>();
        for (const el of all) {
          const componentId = el.kind === 'unregistered' ? this.unregisteredComponentId(el) : el.componentId;
          const list = groups.get(componentId) ?? [];
          list.push(el);
          groups.set(componentId, list);
        }
        return [...groups.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, elements]) => ({
            type: 'group' as const,
            id,
            label: id === '' ? '(プロジェクトルート)' : id,
            elements: elements.sort((a, b) => a.name.localeCompare(b.name))
          }));
      }

      case 'bookmark': {
        const bookmarked = all.filter((e): e is Element => e.kind !== 'unregistered' && !!e.bookmark);
        const unbookmarked = all.filter((e) => e.kind === 'unregistered' || !(e as Element).bookmark);
        bookmarked.sort((a, b) => {
          const ba = (a as Element).bookmark!;
          const bb = (b as Element).bookmark!;
          if (ba.file !== bb.file) return ba.file.localeCompare(bb.file);
          return ba.line - bb.line;
        });
        unbookmarked.sort((a, b) => a.name.localeCompare(b.name));
        return [...bookmarked, ...unbookmarked].map((element) => ({ type: 'element', element }));
      }

      case 'file': {
        const byFile = new Map<string, Element[]>();
        const unassigned: ElementOrUnregistered[] = [];
        for (const el of all) {
          if (el.kind !== 'unregistered' && el.bookmark) {
            const list = byFile.get(el.bookmark.file) ?? [];
            list.push(el);
            byFile.set(el.bookmark.file, list);
          } else {
            unassigned.push(el);
          }
        }
        const groups: Node[] = [...byFile.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([file, elements]) => ({
            type: 'group' as const,
            id: file,
            label: file,
            elements: elements.sort((a, b) => (a.bookmark?.line ?? 0) - (b.bookmark?.line ?? 0))
          }));
        if (unassigned.length > 0) {
          groups.push({ type: 'group', id: UNASSIGNED_GROUP_ID, label: '未割り当て', elements: unassigned });
        }
        return groups;
      }
    }
  }

  private getDetailNodes(el: ElementOrUnregistered): Node[] {
    const nodes: Node[] = [];

    if (el.kind === 'unregistered') {
      nodes.push({ type: 'detail', label: '種別候補', description: el.originHint === 'function' ? '関数' : '値 または 式' });
      nodes.push({ type: 'detail', label: '参照元の式', description: el.referencedBy.join(', ') || '(なし)' });
      return nodes;
    }

    // コンポーネントは「コンポーネント別」表示では親グループとして、それ以外の並び順では
    // 一覧の説明欄(description)として既に表示されているため、詳細行としては重複するので出さない。

    const ownerName = el.name;

    if (el.kind === 'value') {
      nodes.push({ type: 'detail', label: '単位', description: el.unit || '(無次元)', edit: { ownerName, field: 'unit' } });
      nodes.push({ type: 'detail', label: '値域 最小', description: String(el.range.min), edit: { ownerName, field: 'rangeMin' } });
      nodes.push({ type: 'detail', label: '値域 最大', description: String(el.range.max), edit: { ownerName, field: 'rangeMax' } });
      nodes.push({ type: 'detail', label: 'データ型', description: el.dataType, edit: { ownerName, field: 'dataType' } });
      nodes.push({ type: 'detail', label: 'スケール係数', description: String(el.scale), edit: { ownerName, field: 'scale' } });
      nodes.push({
        type: 'detail',
        label: '想定値',
        description: el.assumedValue !== undefined ? String(el.assumedValue) : `${effectiveAssumedValue(el)}（未設定、値域の中央値）`,
        edit: { ownerName, field: 'assumedValue' }
      });
    } else if (el.kind === 'formula') {
      nodes.push({ type: 'detail', label: '計算式', description: el.expression, edit: { ownerName, field: 'expression' } });
      nodes.push({
        type: 'detail',
        label: '要求精度',
        description: `小数第${el.requiredPrecision}位`,
        edit: { ownerName, field: 'requiredPrecision' }
      });
      nodes.push({ type: 'detail', label: '単位', description: el.unit || '(無次元)', edit: { ownerName, field: 'unit' } });
      {
        const check = this.getFormulaTypeCheck(el);
        let description: string = el.preferredDataType;
        if (check.status === 'diff') {
          description = `！${check.preferred} ではオーバーフロー（${check.actual} が必要）`;
        } else if (check.status === 'unchecked') {
          description = `${el.preferredDataType}（？未確認: ${check.reason}）`;
        }
        nodes.push({
          type: 'detail',
          label: '希望データ型',
          description,
          warning: check.status === 'diff',
          unchecked: check.status === 'unchecked',
          edit: { ownerName, field: 'preferredDataType' }
        });
      }
      nodes.push({
        type: 'detail',
        label: '提案状況',
        description: statusOf(el),
        tooltip:
          '「未提案」のままだと、他の式からこの式を参照するコードは生成できません（FR-19）。' +
          '一度「コードを提案」を行うと（挿入前でも）「提案済み」になり、参照可能になります。' +
          '「挿入済み」は実際にエディタへ挿入したかどうかの、自分用の記録です。'
      });
      if (el.generationState) {
        nodes.push({
          type: 'detail',
          label: '生成済みスケール/型',
          description: `${el.generationState.resultScale} / ${el.generationState.resultType}`
        });
      }
      try {
        const ast = parseExpression(el.expression);
        const result = analyzeExpr(ast, el.name, this.model);
        for (const name of [...result.referencedElementNames, ...result.referencedFunctionNames]) {
          nodes.push({ type: 'ref', refName: name });
        }
      } catch (e) {
        const message = e instanceof ParseError ? e.message : String(e);
        nodes.push({ type: 'detail', label: '構文エラー', description: message });
      }
    } else if (el.kind === 'function') {
      nodes.push({
        type: 'detail',
        label: '数学関数',
        description: el.mathFunction,
        edit: { ownerName, field: 'mathFunction' }
      });
      nodes.push({ type: 'detail', label: '引数の型', description: el.argType, edit: { ownerName, field: 'argType' } });
      nodes.push({ type: 'detail', label: '引数の単位', description: el.argUnit || '(無次元)', edit: { ownerName, field: 'argUnit' } });
      nodes.push({ type: 'detail', label: '引数の倍率', description: String(el.argScale), edit: { ownerName, field: 'argScale' } });
      nodes.push({
        type: 'detail',
        label: '引数の有効範囲 最小',
        description: String(el.argRange.min),
        edit: { ownerName, field: 'argRangeMin' }
      });
      nodes.push({
        type: 'detail',
        label: '引数の有効範囲 最大',
        description: String(el.argRange.max),
        edit: { ownerName, field: 'argRangeMax' }
      });
      nodes.push({ type: 'detail', label: '戻り値の型', description: el.returnType, edit: { ownerName, field: 'returnType' } });
      nodes.push({
        type: 'detail',
        label: '戻り値の単位',
        description: el.returnUnit || '(無次元)',
        edit: { ownerName, field: 'returnUnit' }
      });
      nodes.push({
        type: 'detail',
        label: '戻り値の倍率',
        description: String(el.returnScale),
        edit: { ownerName, field: 'returnScale' }
      });
      nodes.push({
        type: 'detail',
        label: '精度',
        description: String(el.precision),
        tooltip: '参考情報として登録・表示するのみで、関数選定（FR-16）の判定条件（型・単位・倍率・有効範囲）には使われません。',
        edit: { ownerName, field: 'precision' }
      });
    }

    if (el.bookmark) {
      const resolvedLabel = el.bookmark.resolved ? '' : '（未解決）';
      nodes.push({
        type: 'detail',
        label: 'ブックマーク',
        description: `${el.bookmark.file}:${el.bookmark.line + 1}${resolvedLabel}`
      });
    } else {
      nodes.push({ type: 'detail', label: 'ブックマーク', description: '(未設定)' });
    }

    return nodes;
  }
}
