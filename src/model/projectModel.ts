import * as path from 'node:path';
import type {
  Block,
  Component,
  Element,
  ElementOrUnregistered,
  FormulaGenerationState,
  MathFunctionKind,
  ProjectSettings,
  UnregisteredElement
} from './types';
import { blockFullPath } from './types';
import {
  discoverComponents,
  loadBlocks,
  loadElements,
  loadProjectSettings,
  resolveNearestComponent,
  saveBlocks,
  saveElements,
  saveProjectSettings
} from './store';
import { findNameConflict, detectCycle, type NameConflict } from './validation';
import { analyzeExpr, mergeUnregistered, type ElementLookup } from '../parser/analyze';
import { parseExpression, ParseError } from '../parser/parser';

export interface FormulaParseIssue {
  formulaName: string;
  message: string;
}

/**
 * ワークスペース全体の要素を集約するインメモリモデル。
 * コンポーネント単位のJSONファイル（FR-31）を読み込み、要素名を軸にした単一の名前空間として扱う（FR-13）。
 */
export class ProjectModel implements ElementLookup {
  private readonly elementsByComponent = new Map<string, Element[]>();
  private readonly blocksByComponent = new Map<string, Block[]>();
  private components: Component[] = [];
  private settings: ProjectSettings = {};

  constructor(private readonly rootDir: string) {
    this.reload();
  }

  reload(): void {
    this.components = discoverComponents(this.rootDir);
    this.elementsByComponent.clear();
    this.blocksByComponent.clear();
    for (const c of this.components) {
      this.elementsByComponent.set(c.id, loadElements(c));
      this.blocksByComponent.set(c.id, loadBlocks(c));
    }
    this.settings = loadProjectSettings(this.rootDir);
  }

  getRootDir(): string {
    return this.rootDir;
  }

  getComponents(): Component[] {
    return this.components;
  }

  /** コード提案・挿入後に、式要素の生成状態（スケール・型）を記録する（FR-19, FR-26）。 */
  setGenerationState(name: string, state: FormulaGenerationState): void {
    const el = this.get(name);
    if (!el || el.kind !== 'formula') throw new Error(`${name} は式要素ではありません`);
    this.upsertElement({ ...el, generationState: state });
  }

  getSettings(): ProjectSettings {
    return this.settings;
  }

  /** プロジェクト設定を更新し、ディスクへ永続化する（`.calc-suggest/settings.json`、プロジェクトルート直下）。 */
  setSettings(settings: ProjectSettings): void {
    this.settings = settings;
    saveProjectSettings(this.rootDir, settings);
  }

  getAllElements(): Element[] {
    return [...this.elementsByComponent.values()].flat();
  }

  get(name: string): Element | undefined {
    return this.getAllElements().find((e) => e.name === name);
  }

  hasFunctionKind(kind: MathFunctionKind): boolean {
    return this.getAllElements().some((e) => e.kind === 'function' && e.mathFunction === kind);
  }

  /** EvalLookup 用: 式要素の計算式文字列を取得する */
  getExpression(name: string): string {
    const el = this.get(name);
    if (!el || el.kind !== 'formula') throw new Error(`${name} は式要素ではありません`);
    return el.expression;
  }

  getComponentElements(componentId: string): Element[] {
    return this.elementsByComponent.get(componentId) ?? [];
  }

  getComponentBlocks(componentId: string): Block[] {
    return this.blocksByComponent.get(componentId) ?? [];
  }

  getAllBlocks(): Block[] {
    return [...this.blocksByComponent.values()].flat();
  }

  /** 指定した経路の直下にある子ブロック一覧（コンポーネント内、ルート直下なら parentPath: []）。 */
  getChildBlocks(componentId: string, parentPath: string[]): Block[] {
    return this.getComponentBlocks(componentId).filter(
      (b) => b.parentPath.length === parentPath.length && b.parentPath.every((n, i) => n === parentPath[i])
    );
  }

  /** 指定した経路の直下にある要素一覧（ブロック直下、あるいはコンポーネント直下なら blockPath: []）。 */
  getElementsAtBlockPath(componentId: string, blockPath: string[]): Element[] {
    return this.getComponentElements(componentId).filter((e) => {
      const p = e.blockPath ?? [];
      return p.length === blockPath.length && p.every((n, i) => n === blockPath[i]);
    });
  }

  /**
   * 新しいコードブロックを作成する（無制限に入れ子可能）。同じ親の中で名前が重複していればエラーを返す。
   * 成功時は undefined を返す。
   */
  addBlock(block: Block): string | undefined {
    const siblings = this.getChildBlocks(block.componentId, block.parentPath);
    if (siblings.some((b) => b.name === block.name)) {
      return `同じ階層に既に "${block.name}" という名前のブロックがあります`;
    }
    const list = [...this.getComponentBlocks(block.componentId), block];
    this.blocksByComponent.set(block.componentId, list);
    const component = this.components.find((c) => c.id === block.componentId);
    if (!component) throw new Error(`コンポーネントが見つかりません: ${block.componentId}`);
    saveBlocks(component, list);
    return undefined;
  }

  /**
   * ブロックを削除する。子ブロックまたは直属の要素が残っている場合は削除せず、その旨のメッセージを返す。
   * 成功時は undefined を返す。
   */
  deleteBlock(componentId: string, blockPath: string[]): string | undefined {
    if (this.getChildBlocks(componentId, blockPath).length > 0) {
      return 'このブロックには子ブロックが含まれているため削除できません。先に子ブロックを削除してください。';
    }
    if (this.getElementsAtBlockPath(componentId, blockPath).length > 0) {
      return 'このブロックには要素が直接登録されているため削除できません。先にブロック内の要素を削除するか移動してください。';
    }
    const list = this.getComponentBlocks(componentId).filter((b) => {
      const full = blockFullPath(b);
      return !(full.length === blockPath.length && full.every((n, i) => n === blockPath[i]));
    });
    this.blocksByComponent.set(componentId, list);
    const component = this.components.find((c) => c.id === componentId);
    if (component) saveBlocks(component, list);
    return undefined;
  }

  resolveComponentForFile(filePath: string): Component {
    return resolveNearestComponent(this.rootDir, filePath, this.components);
  }

  checkNameConflict(name: string): NameConflict | undefined {
    return findNameConflict(
      name,
      this.getAllElements().map((e) => ({ name: e.name, kind: e.kind, componentId: e.componentId }))
    );
  }

  /** 要素を追加/更新して、所属コンポーネントのファイルへ保存する。 */
  upsertElement(element: Element): void {
    const list = this.elementsByComponent.get(element.componentId) ?? [];
    const idx = list.findIndex((e) => e.name === element.name);
    if (idx >= 0) list[idx] = element;
    else list.push(element);
    this.elementsByComponent.set(element.componentId, list);
    const component = this.components.find((c) => c.id === element.componentId);
    if (!component) throw new Error(`コンポーネントが見つかりません: ${element.componentId}`);
    saveElements(component, list);
  }

  /** 要素を削除する。他の式から参照されている場合は参照元の名前一覧を返す（削除は行わない）。 */
  findReferencingFormulas(name: string): string[] {
    const referencing: string[] = [];
    for (const el of this.getAllElements()) {
      if (el.kind !== 'formula') continue;
      let ast;
      try {
        ast = parseExpression(el.expression);
      } catch {
        continue;
      }
      const result = analyzeExpr(ast, el.name, this);
      if (result.referencedElementNames.includes(name) || result.referencedFunctionNames.includes(name)) {
        referencing.push(el.name);
      }
    }
    return referencing;
  }

  deleteElement(name: string): void {
    const el = this.get(name);
    if (!el) return;
    const list = this.elementsByComponent.get(el.componentId) ?? [];
    const next = list.filter((e) => e.name !== name);
    this.elementsByComponent.set(el.componentId, next);
    const component = this.components.find((c) => c.id === el.componentId);
    if (component) saveElements(component, next);
  }

  /** 数式中の未登録要素を全式について集計する（FR-06/06a/06b）。 */
  computeUnregisteredElements(): { unregistered: UnregisteredElement[]; parseIssues: FormulaParseIssue[] } {
    const parseIssues: FormulaParseIssue[] = [];
    const results: UnregisteredElement[][] = [];
    for (const el of this.getAllElements()) {
      if (el.kind !== 'formula') continue;
      try {
        const ast = parseExpression(el.expression);
        const result = analyzeExpr(ast, el.name, this);
        results.push(result.unregistered);
      } catch (e) {
        const message = e instanceof ParseError ? e.message : String(e);
        parseIssues.push({ formulaName: el.name, message });
      }
    }
    return { unregistered: mergeUnregistered(results), parseIssues };
  }

  /** 式同士の循環参照を検出する（FR-09）。見つかった場合は循環経路を返す。 */
  detectFormulaCycle(): string[] | undefined {
    const graph = new Map<string, string[]>();
    for (const el of this.getAllElements()) {
      if (el.kind !== 'formula') continue;
      let ast;
      try {
        ast = parseExpression(el.expression);
      } catch {
        graph.set(el.name, []);
        continue;
      }
      const result = analyzeExpr(ast, el.name, this);
      graph.set(el.name, result.referencedFormulaNames);
    }
    return detectCycle(graph);
  }

  getAllAsList(): ElementOrUnregistered[] {
    const { unregistered } = this.computeUnregisteredElements();
    return [...this.getAllElements(), ...unregistered];
  }

  toRelativePath(absPath: string): string {
    return path.relative(this.rootDir, absPath).split(path.sep).join('/');
  }

  toAbsolutePath(relPath: string): string {
    return path.join(this.rootDir, ...relPath.split('/'));
  }
}
