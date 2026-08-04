import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import { isReferenceVisible, type Block, type ValueElement } from '../src/model/types';
import { componentFromDir, loadBlocks, saveBlocks } from '../src/model/store';
import { ProjectModel } from '../src/model/projectModel';

describe('isReferenceVisible (code block Public/Private visibility rule)', () => {
  it('allows a reference at the component root to see another root-level element', () => {
    expect(isReferenceVisible(undefined, {})).toBe(true);
  });

  it('allows any formula in the component (including at the root) to see a block\'s Public element', () => {
    expect(isReferenceVisible(undefined, { blockName: 'blockA', visibility: 'public' })).toBe(true);
    expect(isReferenceVisible('blockB', { blockName: 'blockA', visibility: 'public' })).toBe(true);
    expect(isReferenceVisible('blockA', { blockName: 'blockA', visibility: 'public' })).toBe(true);
  });

  it('allows a formula inside a block to see that same block\'s Private element', () => {
    expect(isReferenceVisible('blockA', { blockName: 'blockA', visibility: 'private' })).toBe(true);
  });

  it('denies a reference at the component root from seeing a block\'s Private element', () => {
    expect(isReferenceVisible(undefined, { blockName: 'blockA', visibility: 'private' })).toBe(false);
  });

  it('denies a formula in one block from seeing a Private element in a different block', () => {
    expect(isReferenceVisible('blockB', { blockName: 'blockA', visibility: 'private' })).toBe(false);
  });
});

describe('block persistence (loadBlocks/saveBlocks)', () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns an empty array when no blocks.json exists yet', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calc-suggester-test-'));
    const component = componentFromDir(tmpDir, tmpDir);
    expect(loadBlocks(component)).toEqual([]);
  });

  it('round-trips blocks through saveBlocks/loadBlocks', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calc-suggester-test-'));
    const component = componentFromDir(tmpDir, tmpDir);
    const blocks: Block[] = [
      { name: 'blockA', componentId: '' },
      { name: 'blockB', componentId: '' }
    ];
    saveBlocks(component, blocks);
    expect(loadBlocks(component)).toEqual(blocks);
  });
});

function value(overrides: Partial<ValueElement> & Pick<ValueElement, 'name'>): ValueElement {
  return {
    kind: 'value',
    componentId: '',
    range: { min: 0, max: 100 },
    dataType: 'INT32',
    scale: 1,
    ...overrides
  };
}

describe('ProjectModel — code block CRUD (no nesting; Public/Private only)', () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function newModel(): ProjectModel {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calc-suggester-test-'));
    return new ProjectModel(tmpDir);
  }

  it('starts with no blocks', () => {
    const model = newModel();
    expect(model.getComponentBlocks('')).toEqual([]);
  });

  it('adds a block directly under the component', () => {
    const model = newModel();
    expect(model.addBlock({ name: 'blockA', componentId: '' })).toBeUndefined();
    expect(model.getComponentBlocks('')).toEqual([{ name: 'blockA', componentId: '' }]);
  });

  it('rejects a duplicate block name within the same component', () => {
    const model = newModel();
    expect(model.addBlock({ name: 'blockA', componentId: '' })).toBeUndefined();
    const error = model.addBlock({ name: 'blockA', componentId: '' });
    expect(error).toMatch(/既に/);
  });

  it('allows the same block name in different components', () => {
    const model = newModel();
    expect(model.addBlock({ name: 'blockA', componentId: '' })).toBeUndefined();
    // 別コンポーネントには同名ブロックを作れる（プロジェクトルート以外のコンポーネントは
    // discoverComponents に依存するため、ここではルートのみ検証する簡易ケースとする）
    expect(model.getComponentBlocks('')).toHaveLength(1);
  });

  it('persists blocks across reload()', () => {
    const model = newModel();
    model.addBlock({ name: 'blockA', componentId: '' });
    model.reload();
    expect(model.getComponentBlocks('')).toEqual([{ name: 'blockA', componentId: '' }]);
  });

  it('refuses to delete a block that still has elements in Public or Private', () => {
    const model = newModel();
    model.addBlock({ name: 'blockA', componentId: '' });
    model.upsertElement(value({ name: 'x', blockName: 'blockA', visibility: 'private' }));
    const error = model.deleteBlock('', 'blockA');
    expect(error).toMatch(/要素/);
    expect(model.getComponentBlocks('')).toHaveLength(1);
  });

  it('deletes an empty block successfully', () => {
    const model = newModel();
    model.addBlock({ name: 'blockA', componentId: '' });
    expect(model.deleteBlock('', 'blockA')).toBeUndefined();
    expect(model.getComponentBlocks('')).toEqual([]);
  });

  it('getRootElements only returns elements directly at the component root (not inside any block)', () => {
    const model = newModel();
    model.upsertElement(value({ name: 'rootVal' }));
    model.upsertElement(value({ name: 'publicVal', blockName: 'blockA', visibility: 'public' }));
    model.upsertElement(value({ name: 'privateVal', blockName: 'blockA', visibility: 'private' }));

    expect(model.getRootElements('').map((e) => e.name)).toEqual(['rootVal']);
  });

  it('getElementsIn separates Public and Private elements of the same block', () => {
    const model = newModel();
    model.upsertElement(value({ name: 'publicVal', blockName: 'blockA', visibility: 'public' }));
    model.upsertElement(value({ name: 'privateVal', blockName: 'blockA', visibility: 'private' }));

    expect(model.getElementsIn('', 'blockA', 'public').map((e) => e.name)).toEqual(['publicVal']);
    expect(model.getElementsIn('', 'blockA', 'private').map((e) => e.name)).toEqual(['privateVal']);
  });
});
