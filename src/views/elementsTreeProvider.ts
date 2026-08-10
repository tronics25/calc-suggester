import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { BlockVisibility, Element, ElementOrUnregistered, FormulaElement, FunctionElement, UnregisteredElement, ValueElement } from '../model/types';
import { effectiveAssumedValue, FORWARD_TRIG_KINDS, INVERSE_TRIG_KINDS, isReferenceVisible, MATH_FUNCTION_ALIASES, UNITLESS_KINDS } from '../model/types';
import type { DataType } from '../model/dataTypes';
import { parseExpression, ParseError } from '../parser/parser';
import type { Expr } from '../parser/ast';
import { analyzeExpr } from '../parser/analyze';
import { generateCode } from '../codegen/generate';
import { inferRealRange } from '../codegen/rangeInfer';
import { selectFunction } from '../codegen/functionSelect';
import { Fraction } from '../codegen/fraction';
import { formatPreviewNumber } from '../util/format';

/**
 * 要素一覧の並び順。コンポーネント／コードブロックの階層構造は並び順に関わらず常に表示され、
 * ここで選ぶのは各階層（コンポーネント直下・各ブロック直下）の中で要素をどう並べる/グループ化するかだけ。
 */
export type SortMode = 'name' | 'bookmark' | 'file';

export const SORT_MODE_LABELS: Record<SortMode, string> = {
  name: '要素名順',
  bookmark: 'ブックマーク位置順',
  file: 'ファイル別'
};

interface ElementNode {
  type: 'element';
  element: ElementOrUnregistered;
}
/** コンポーネント（常にツリーの最上位に表示される）。 */
interface GroupNode {
  type: 'group';
  /** コンポーネントID */
  id: string;
  label: string;
}
/** コンポーネント直下のコードブロック（入れ子不可。中は常にPublic/Privateの2区画）。 */
interface BlockNode {
  type: 'block';
  componentId: string;
  name: string;
}
/** ブロック内のPublic区画・Private区画。要素はこのどちらかに直接追加する。 */
interface VisibilityGroupNode {
  type: 'visibilityGroup';
  componentId: string;
  blockName: string;
  visibility: BlockVisibility;
}
/** 「ファイル別」並び順の時だけ、コンポーネント/ブロック直下に現れる、ブックマーク先ファイルによる小グループ。 */
interface FileGroupNode {
  type: 'fileGroup';
  /** 空文字列は「未割り当て（ブックマーク無し）」を示す */
  file: string;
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
  | 'conversionFactor'
  | 'angleUnit';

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
  /** 式の計算式中で実際に使われている名前（sin等の一般名の場合もある） */
  refName: string;
  /**
   * refNameが一般名（sin等）で、それに適合する登録済み関数要素が具体的に選定できた場合、
   * その要素の実際の名前（例: sin_i32）。未設定ならrefNameをそのまま要素名として扱う。
   */
  resolvedName?: string;
  /** 適合する関数要素が1つも見つからなかった場合の理由（表示上の警告用） */
  unresolvedReason?: string;
}

type Node = ElementNode | GroupNode | DetailNode | RefNode | BlockNode | VisibilityGroupNode | FileGroupNode;

/** ASTの中から、指定した名前で呼ばれている最初の関数呼び出しノードを探す（表示用の簡易探索）。 */
function findFirstCallByName(node: Expr, name: string): (Expr & { type: 'call' }) | undefined {
  switch (node.type) {
    case 'num':
    case 'const':
    case 'ident':
      return undefined;
    case 'unary':
      return findFirstCallByName(node.expr, name);
    case 'binary':
      return findFirstCallByName(node.left, name) ?? findFirstCallByName(node.right, name);
    case 'call': {
      if (node.name === name) return node;
      for (const arg of node.args) {
        const found = findFirstCallByName(arg, name);
        if (found) return found;
      }
      return undefined;
    }
  }
}

/** 希望データ型のオーバーフロー事前チェックの結果。「問題なし」と「判定できない」を区別する。 */
type FormulaTypeCheck =
  | { status: 'ok' }
  | { status: 'diff'; preferred: DataType; actual: DataType }
  | { status: 'unchecked'; reason: string };

function statusOf(el: ElementOrUnregistered): string {
  if (el.kind === 'unregistered') return '未登録';
  if (el.kind !== 'formula') return '';
  if (!el.generationState) return '未提案';
  return el.generationState.status === 'inserted' ? '挿入済み' : '提案済み';
}

/**
 * 単位・スケール係数を要素名にあわせて表示する。
 * 値要素は「要素名[単位(x倍率)]」の形式（例: `length_bm[mm(x100)]`）。単位が無い場合は
 * 「要素名[(x倍率)]」、倍率が1（実質スケールなし）の場合は倍率部分を省略する。
 * 式要素は倍率という単一の固定値を持たない（要求精度・生成後のresultScaleは別概念）ため、
 * 従来どおり単位のみ「要素名[単位]」の形式で表示する。
 */
function elementLabel(el: ElementOrUnregistered): string {
  if (el.kind === 'value') {
    const parts = [el.unit ?? ''];
    if (el.scale !== 1) parts.push(`(x${formatPreviewNumber(el.scale)})`);
    const bracket = parts.filter(Boolean).join('');
    return bracket ? `${el.name}[${bracket}]` : el.name;
  }
  if (el.kind === 'formula' && el.unit) {
    return `${el.name}[${el.unit}]`;
  }
  return el.name;
}

/**
 * 値要素の一覧上の右寄せ表示（description）。値域が一点（min＝max）なら実質定数とみなし
 * 「= 値」を表示する。幅のある値域（変動値）の場合は、現在の想定値と値域を「= 想定値(min~max)」
 * の形（例: `= 50(3~100)`）で表示する。式要素の「= 実際の値(仕様上の値)」と同じ書式に揃える。
 */
function valueSummary(el: ValueElement): string {
  if (el.range.min === el.range.max) {
    return `= ${formatPreviewNumber(el.range.min)}`;
  }
  const current = effectiveAssumedValue(el);
  return `= ${formatPreviewNumber(current)}(${formatPreviewNumber(el.range.min)}~${formatPreviewNumber(el.range.max)})`;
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

  private sortMode: SortMode = 'name';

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

  /** 未登録要素をどのブロック（あるいはコンポーネント直下）に表示するか。参照元の式の所属ブロックをそのまま使う。 */
  private unregisteredLocation(u: UnregisteredElement): { blockName?: string; visibility?: BlockVisibility } {
    for (const name of u.referencedBy) {
      const referencing = this.model.get(name);
      if (referencing) return { blockName: referencing.blockName, visibility: referencing.visibility };
    }
    return {};
  }

  private locationKey(componentId: string, blockName: string | undefined, visibility: BlockVisibility | undefined): string {
    return `${componentId}::${blockName ?? ''}::${visibility ?? ''}`;
  }

  /** componentId＋所属ブロック＋公開範囲 ごとに、そこへ直接属する要素（登録済み・未登録とも）をまとめた索引を作る。 */
  private buildLocationIndex(): Map<string, ElementOrUnregistered[]> {
    const index = new Map<string, ElementOrUnregistered[]>();
    const add = (componentId: string, blockName: string | undefined, visibility: BlockVisibility | undefined, el: ElementOrUnregistered) => {
      const key = this.locationKey(componentId, blockName, visibility);
      const list = index.get(key) ?? [];
      list.push(el);
      index.set(key, list);
    };
    for (const el of this.model.getAllAsList()) {
      if (el.kind === 'unregistered') {
        const loc = this.unregisteredLocation(el);
        add(this.unregisteredComponentId(el), loc.blockName, loc.visibility, el);
      } else {
        add(el.componentId, el.blockName, el.visibility, el);
      }
    }
    return index;
  }

  /** コンポーネント直下の子ノード（ブロック＋ブロックの外の要素）を返す。 */
  private getComponentChildren(componentId: string): Node[] {
    const blockNodes: Node[] = this.model
      .getComponentBlocks(componentId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((b) => ({ type: 'block' as const, componentId, name: b.name }));
    const elements = this.buildLocationIndex().get(this.locationKey(componentId, undefined, undefined)) ?? [];
    return [...blockNodes, ...this.buildLeafNodes(elements)];
  }

  /** ブロックの子ノード。常にPublic/Privateの2区画を返す（要素が無くても常に両方表示する）。 */
  private getBlockChildNodes(componentId: string, blockName: string): Node[] {
    return [
      { type: 'visibilityGroup', componentId, blockName, visibility: 'public' },
      { type: 'visibilityGroup', componentId, blockName, visibility: 'private' }
    ];
  }

  /** Public/Private区画直下の要素一覧。 */
  private getVisibilityGroupChildren(componentId: string, blockName: string, visibility: BlockVisibility): Node[] {
    const elements = this.buildLocationIndex().get(this.locationKey(componentId, blockName, visibility)) ?? [];
    return this.buildLeafNodes(elements);
  }

  /**
   * ある階層（コンポーネント直下、あるいは特定のブロック直下）にある要素そのものを、
   * 現在の並び順設定に従って並べる/グループ化する（並び順はこの階層内でのみ効く。
   * コンポーネント／コードブロックという外側の階層構造自体は並び順に関わらず常に表示される）。
   */
  private buildLeafNodes(elements: ElementOrUnregistered[]): Node[] {
    if (this.sortMode === 'bookmark') {
      const bookmarked = elements.filter((e): e is Element => e.kind !== 'unregistered' && !!e.bookmark);
      const unbookmarked = elements.filter((e) => e.kind === 'unregistered' || !(e as Element).bookmark);
      bookmarked.sort((a, b) => {
        const ba = (a as Element).bookmark!;
        const bb = (b as Element).bookmark!;
        if (ba.file !== bb.file) return ba.file.localeCompare(bb.file);
        return ba.line - bb.line;
      });
      unbookmarked.sort((a, b) => a.name.localeCompare(b.name));
      return [...bookmarked, ...unbookmarked].map((element) => ({ type: 'element' as const, element }));
    }

    if (this.sortMode === 'file') {
      const byFile = new Map<string, Element[]>();
      const unassigned: ElementOrUnregistered[] = [];
      for (const el of elements) {
        if (el.kind !== 'unregistered' && el.bookmark) {
          const list = byFile.get(el.bookmark.file) ?? [];
          list.push(el);
          byFile.set(el.bookmark.file, list);
        } else {
          unassigned.push(el);
        }
      }
      // ブックマーク付きの要素が1つも無い階層では、わざわざファイル別の空フォルダ構造を
      // 作らず、通常の名前順のフラットな一覧にフォールバックする。
      if (byFile.size === 0) {
        return [...elements].sort((a, b) => a.name.localeCompare(b.name)).map((element) => ({ type: 'element' as const, element }));
      }
      const groups: Node[] = [...byFile.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([file, els]) => ({
          type: 'fileGroup' as const,
          file,
          elements: els.sort((a, b) => (a.bookmark?.line ?? 0) - (b.bookmark?.line ?? 0))
        }));
      if (unassigned.length > 0) {
        groups.push({ type: 'fileGroup', file: '', elements: unassigned.sort((a, b) => a.name.localeCompare(b.name)) });
      }
      return groups;
    }

    // 'name'（既定）
    return [...elements].sort((a, b) => a.name.localeCompare(b.name)).map((element) => ({ type: 'element' as const, element }));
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

  /**
   * 一覧の要素名右側に表示する式要素の要約と、希望データ型のオーバーフロー確認結果を、
   * 1回のgenerateCode呼び出しでまとめて求める（getFormulaTypeCheckと同じ計算だが、
   * 一覧の行表示ではこちらを使い、実行結果シミュレーション（実際の生の値）と
   * 仕様上の（実数の）計算結果を両方あわせて「= 実際の値(仕様上の値)」の形で示す）。
   */
  private getFormulaSummary(el: FormulaElement): { preview?: string; check: FormulaTypeCheck } {
    try {
      const result = generateCode(el.name, this.model);
      if (result.status !== 'ok') {
        return { check: { status: 'unchecked', reason: result.message } };
      }
      let preview: string | undefined;
      if (result.fixedPointRawValue !== undefined && result.previewValue !== undefined) {
        preview = `= ${result.fixedPointRawValue}(${formatPreviewNumber(result.previewValue)})`;
      } else if (result.previewValue !== undefined) {
        preview = `= ${formatPreviewNumber(result.previewValue)}`;
      }
      const check: FormulaTypeCheck = result.typeDiff ? { status: 'diff', ...result.typeDiff } : { status: 'ok' };
      return { preview, check };
    } catch (e) {
      return { check: { status: 'unchecked', reason: e instanceof Error ? e.message : String(e) } };
    }
  }

  /**
   * 式が数学関数の一般名（sin, sqrt等）で関数を呼び出している場合、一覧上は「参照(未登録)」に
   * 見えてしまう（一般名そのものに一致する要素は存在しないため）。実際にはFR-16の関数選定で
   * 具体的な登録済み関数要素へ解決されるので、その解決結果を表示用に求める（簡易版:
   * 引数の値域による絞り込みのみ行い、スケールの完全一致優先は行わない。実際のコード生成
   * （scalePlan.ts）はより厳密な選定を別途行う）。
   */
  private resolveFunctionRef(
    formulaAst: Expr,
    refName: string,
    formulaBlockName: string | undefined
  ): { name: string; unresolvedReason?: string } {
    const direct = this.model.get(refName);
    if (direct && direct.kind === 'function') {
      if (!isReferenceVisible(formulaBlockName, direct)) {
        return { name: refName, unresolvedReason: 'この式のスコープから見えない位置（別のブロックのPrivate区画）にあります' };
      }
      return { name: refName };
    }
    const mathKind = MATH_FUNCTION_ALIASES[refName];
    if (!mathKind) return { name: refName };

    const callNode = findFirstCallByName(formulaAst, refName);
    if (!callNode || callNode.args.length !== 1) return { name: refName };

    try {
      const argRange = inferRealRange(callNode.args[0], this.model, new Map());
      const argNode = callNode.args[0];
      const argScale =
        argNode.type === 'ident' && this.model.get(argNode.name)?.kind === 'value'
          ? Fraction.fromReal((this.model.get(argNode.name) as Extract<Element, { kind: 'value' }>).scale)
          : Fraction.of(1);
      // ブロックのスコープから見えない関数要素は候補から除外する（実際のコード生成と同じ扱い）
      const candidates = this.model
        .getAllElements()
        .filter((e): e is FunctionElement => e.kind === 'function' && isReferenceVisible(formulaBlockName, e));
      const selection = selectFunction(mathKind, argRange, argScale, candidates);
      if (!selection) {
        return { name: refName, unresolvedReason: `適合する登録済み関数要素が見つかりません（${mathKind}）` };
      }
      return { name: selection.element.name };
    } catch {
      return { name: refName };
    }
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === 'group') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = 'componentGroup';
      item.iconPath = new vscode.ThemeIcon('folder');
      return item;
    }
    if (node.type === 'fileGroup') {
      const item = new vscode.TreeItem(node.file === '' ? '未割り当て' : node.file, vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = 'fileGroup';
      item.iconPath = new vscode.ThemeIcon('folder-opened');
      return item;
    }
    if (node.type === 'block') {
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.contextValue = 'block';
      item.iconPath = new vscode.ThemeIcon('package');
      item.description = 'コードブロック';
      item.tooltip = 'この中の要素はPublic区画・Private区画のどちらかに追加します。';
      return item;
    }
    if (node.type === 'visibilityGroup') {
      const isPublic = node.visibility === 'public';
      const item = new vscode.TreeItem(isPublic ? 'Public' : 'Private', vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = 'visibilityGroup';
      item.iconPath = new vscode.ThemeIcon(isPublic ? 'unlock' : 'lock');
      item.tooltip = isPublic
        ? 'この中の要素は、同じコンポーネント内のどの式からも参照できます。'
        : 'この中の要素は、同じブロック（' + node.blockName + '）の中の式からのみ参照できます。';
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
      const effectiveName = node.resolvedName ?? node.refName;
      const el = this.model.get(effectiveName);
      const label = el ? elementLabel(el) : effectiveName;
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      if (node.unresolvedReason) {
        item.description = `！${node.refName}() (${node.unresolvedReason})`;
        item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
        item.tooltip = node.unresolvedReason;
      } else if (node.resolvedName) {
        // sin等の一般名で呼ばれているが、FR-16の関数選定により具体的な登録済み関数要素へ解決できた場合
        item.description = `参照 (${node.refName}() として選定)`;
        item.iconPath = el ? iconFor(el) : new vscode.ThemeIcon('symbol-method');
        item.tooltip = `計算式では '${node.refName}(...)' と一般名で呼ばれていますが、値域・型に基づき '${effectiveName}' が選定されます（FR-16）。`;
      } else {
        item.description = el ? `参照 (${el.kind})` : '参照 (未登録)';
        item.iconPath = el ? iconFor(el) : new vscode.ThemeIcon('warning');
      }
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
      // ブックマークの登録済み／未登録で、一覧上のアイコン（package.jsonのview/item/context、
      // inline@のwhen句）を切り替えられるよう、contextValueにも状態を反映する。
      if (el.bookmark) item.contextValue += '-bookmarked';
      // 所属コンポーネント／ブロックは常にツリーの階層構造（グループ・ブロックノード）自体が
      // 示しているため、ここでは二重表示しない（FR-32）。
      // 値・式・関数要素は、一覧上で値域・計算結果・割り当て関数が一目で分かるよう、要素名の
      // 右側（description領域）に要約を先頭に出す。
      // 値要素: 「= 値」（固定値）または「= MIN ~ MAX」（値域のある変動値）
      // 式要素: 「= 実行結果シミュレーションの生の値(仕様上の実数値)」
      // 関数要素: 割り当てられている数学関数の種類（例: cos）
      const parts: string[] = [];
      let formulaCheck: FormulaTypeCheck = { status: 'ok' };
      if (el.kind === 'value') {
        parts.push(valueSummary(el));
      } else if (el.kind === 'function') {
        parts.push(el.mathFunction);
      } else if (el.kind === 'formula') {
        const summary = this.getFormulaSummary(el);
        if (summary.preview) parts.push(summary.preview);
        formulaCheck = summary.check;
      }
      parts.push(statusOf(el));
      if (el.kind === 'formula') {
        const check = formulaCheck;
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
      return this.getComponentChildren(node.id);
    }
    if (node.type === 'block') {
      return this.getBlockChildNodes(node.componentId, node.name);
    }
    if (node.type === 'visibilityGroup') {
      return this.getVisibilityGroupChildren(node.componentId, node.blockName, node.visibility);
    }
    if (node.type === 'fileGroup') {
      return node.elements.map((element) => ({ type: 'element', element }));
    }
    if (node.type === 'element') {
      return this.getDetailNodes(node.element);
    }
    return [];
  }

  /**
   * コンポーネント／コードブロックの階層構造は、並び順設定に関わらず常にツリーの骨格として表示する
   * （並び順は各階層内の要素の並べ方だけに影響する。{@link buildLeafNodes} 参照）。
   * 少なくとも1つの要素（ブロックの中に限らず）を持つコンポーネントだけを一覧に出す。
   */
  private getRootNodes(): Node[] {
    const all = this.model.getAllAsList();
    const componentIds = new Set<string>();
    for (const el of all) {
      componentIds.add(el.kind === 'unregistered' ? this.unregisteredComponentId(el) : el.componentId);
    }
    return [...componentIds]
      .sort((a, b) => a.localeCompare(b))
      .map((id) => ({
        type: 'group' as const,
        id,
        label: id === '' ? '(プロジェクトルート)' : id
      }));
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
        for (const name of result.referencedElementNames) {
          const refEl = this.model.get(name);
          const outOfScope = refEl && !isReferenceVisible(el.blockName, refEl);
          nodes.push({
            type: 'ref',
            refName: name,
            unresolvedReason: outOfScope ? 'この式のスコープから見えない位置（別のブロックのPrivate区画）にあります' : undefined
          });
        }
        for (const name of result.referencedFunctionNames) {
          const resolved = this.resolveFunctionRef(ast, name, el.blockName);
          nodes.push({
            type: 'ref',
            refName: name,
            resolvedName: resolved.name !== name ? resolved.name : undefined,
            unresolvedReason: resolved.unresolvedReason
          });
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
      if (FORWARD_TRIG_KINDS.includes(el.mathFunction)) {
        // sin/cos/tan: 引数は角度（radian/degree選択式）
        nodes.push({
          type: 'detail',
          label: '引数の角度単位',
          description: el.angleUnit ?? 'radian',
          edit: { ownerName, field: 'angleUnit' }
        });
      } else if (INVERSE_TRIG_KINDS.includes(el.mathFunction) || UNITLESS_KINDS.includes(el.mathFunction)) {
        // asin/acos/atanの引数、sqrt/absの引数・戻り値: 無次元（単位指定不可）
        nodes.push({ type: 'detail', label: '引数の単位', description: '(無次元)' });
      } else {
        nodes.push({ type: 'detail', label: '引数の単位', description: el.argUnit || '(無次元)', edit: { ownerName, field: 'argUnit' } });
      }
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
      if (INVERSE_TRIG_KINDS.includes(el.mathFunction)) {
        // asin/acos/atan: 戻り値は角度（radian/degree選択式）
        nodes.push({
          type: 'detail',
          label: '戻り値の角度単位',
          description: el.angleUnit ?? 'radian',
          edit: { ownerName, field: 'angleUnit' }
        });
      } else if (FORWARD_TRIG_KINDS.includes(el.mathFunction) || UNITLESS_KINDS.includes(el.mathFunction)) {
        // sin/cos/tanの戻り値、sqrt/absの引数・戻り値: 無次元（単位指定不可）
        nodes.push({ type: 'detail', label: '戻り値の単位', description: '(無次元)' });
      } else {
        nodes.push({
          type: 'detail',
          label: '戻り値の単位',
          description: el.returnUnit || '(無次元)',
          edit: { ownerName, field: 'returnUnit' }
        });
      }
      nodes.push({
        type: 'detail',
        label: '戻り値の倍率',
        description: String(el.returnScale),
        edit: { ownerName, field: 'returnScale' }
      });
      if (el.mathFunction === 'convert') {
        nodes.push({
          type: 'detail',
          label: '変換係数',
          description: el.conversionFactor !== undefined ? String(el.conversionFactor) : '(未設定、1として扱う)',
          tooltip: '単位変換のプレビュー計算に使う係数（real_output = real_input × 係数）。mathFunctionがconvertの場合のみ使用します。',
          edit: { ownerName, field: 'conversionFactor' }
        });
      }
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
