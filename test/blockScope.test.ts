import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import { blockFullPath, isBlockPathVisibleFrom, type Block, type ValueElement } from '../src/model/types';
import { componentFromDir, loadBlocks, saveBlocks } from '../src/model/store';
import { ProjectModel } from '../src/model/projectModel';

describe('isBlockPathVisibleFrom (nested code block visibility rule)', () => {
  it('allows a root-level reference to see another root-level element', () => {
    expect(isBlockPathVisibleFrom([], [])).toBe(true);
    expect(isBlockPathVisibleFrom(undefined, undefined)).toBe(true);
  });

  it('allows a formula inside a block to see an element at the component root (inner sees outer)', () => {
    expect(isBlockPathVisibleFrom(['blockA'], [])).toBe(true);
    expect(isBlockPathVisibleFrom(['blockA', 'blockB', 'blockC'], [])).toBe(true);
  });

  it('allows a formula inside a nested block to see an element in an ancestor block', () => {
    expect(isBlockPathVisibleFrom(['blockA', 'blockB', 'blockC'], ['blockA'])).toBe(true);
    expect(isBlockPathVisibleFrom(['blockA', 'blockB', 'blockC'], ['blockA', 'blockB'])).toBe(true);
  });

  it('allows a formula to see another element in the exact same block', () => {
    expect(isBlockPathVisibleFrom(['blockA'], ['blockA'])).toBe(true);
  });

  it('denies a root-level reference from seeing an element inside a block (outer cannot see inner)', () => {
    expect(isBlockPathVisibleFrom([], ['blockA'])).toBe(false);
  });

  it('denies a formula from seeing an element in a sibling block', () => {
    expect(isBlockPathVisibleFrom(['blockA'], ['blockB'])).toBe(false);
    expect(isBlockPathVisibleFrom(['blockA', 'blockB'], ['blockA', 'blockC'])).toBe(false);
  });

  it('denies a formula in a parent block from seeing an element in its own child block', () => {
    expect(isBlockPathVisibleFrom(['blockA'], ['blockA', 'blockB'])).toBe(false);
  });
});

describe('blockFullPath', () => {
  it('appends the block name to its parent path', () => {
    const block: Block = { name: 'inner', componentId: '', parentPath: ['outer'] };
    expect(blockFullPath(block)).toEqual(['outer', 'inner']);
  });

  it('is just [name] for a root-level block', () => {
    const block: Block = { name: 'outer', componentId: '', parentPath: [] };
    expect(blockFullPath(block)).toEqual(['outer']);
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

  it('round-trips nested blocks through saveBlocks/loadBlocks', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calc-suggester-test-'));
    const component = componentFromDir(tmpDir, tmpDir);
    const blocks: Block[] = [
      { name: 'blockA', componentId: '', parentPath: [] },
      { name: 'blockB', componentId: '', parentPath: ['blockA'] }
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

describe('ProjectModel — nested code block CRUD', () => {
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

  it('adds a root-level block and an unlimited-depth nested block under it', () => {
    const model = newModel();
    expect(model.addBlock({ name: 'blockA', componentId: '', parentPath: [] })).toBeUndefined();
    expect(model.addBlock({ name: 'blockB', componentId: '', parentPath: ['blockA'] })).toBeUndefined();
    expect(model.addBlock({ name: 'blockC', componentId: '', parentPath: ['blockA', 'blockB'] })).toBeUndefined();

    expect(model.getChildBlocks('', [])).toEqual([{ name: 'blockA', componentId: '', parentPath: [] }]);
    expect(model.getChildBlocks('', ['blockA'])).toEqual([{ name: 'blockB', componentId: '', parentPath: ['blockA'] }]);
    expect(model.getChildBlocks('', ['blockA', 'blockB'])).toEqual([
      { name: 'blockC', componentId: '', parentPath: ['blockA', 'blockB'] }
    ]);
  });

  it('rejects a duplicate block name within the same parent', () => {
    const model = newModel();
    expect(model.addBlock({ name: 'blockA', componentId: '', parentPath: [] })).toBeUndefined();
    const error = model.addBlock({ name: 'blockA', componentId: '', parentPath: [] });
    expect(error).toMatch(/既に/);
  });

  it('allows the same block name in different parents (namespaces are per-parent)', () => {
    const model = newModel();
    expect(model.addBlock({ name: 'blockA', componentId: '', parentPath: [] })).toBeUndefined();
    expect(model.addBlock({ name: 'blockX', componentId: '', parentPath: ['blockA'] })).toBeUndefined();
    // ルート直下にも同名 "blockX" を作れる（親が異なるため衝突しない）
    expect(model.addBlock({ name: 'blockX', componentId: '', parentPath: [] })).toBeUndefined();
  });

  it('persists blocks across reload()', () => {
    const model = newModel();
    model.addBlock({ name: 'blockA', componentId: '', parentPath: [] });
    model.reload();
    expect(model.getComponentBlocks('')).toEqual([{ name: 'blockA', componentId: '', parentPath: [] }]);
  });

  it('refuses to delete a block that still has child blocks', () => {
    const model = newModel();
    model.addBlock({ name: 'blockA', componentId: '', parentPath: [] });
    model.addBlock({ name: 'blockB', componentId: '', parentPath: ['blockA'] });
    const error = model.deleteBlock('', ['blockA']);
    expect(error).toMatch(/子ブロック/);
    expect(model.getComponentBlocks('')).toHaveLength(2);
  });

  it('refuses to delete a block that still has elements directly inside it', () => {
    const model = newModel();
    model.addBlock({ name: 'blockA', componentId: '', parentPath: [] });
    model.upsertElement(value({ name: 'x', blockPath: ['blockA'] }));
    const error = model.deleteBlock('', ['blockA']);
    expect(error).toMatch(/要素/);
    expect(model.getComponentBlocks('')).toHaveLength(1);
  });

  it('deletes an empty leaf block successfully', () => {
    const model = newModel();
    model.addBlock({ name: 'blockA', componentId: '', parentPath: [] });
    expect(model.deleteBlock('', ['blockA'])).toBeUndefined();
    expect(model.getComponentBlocks('')).toEqual([]);
  });

  it('getElementsAtBlockPath only returns elements directly at that exact path (not descendants)', () => {
    const model = newModel();
    model.upsertElement(value({ name: 'rootVal' }));
    model.upsertElement(value({ name: 'blockVal', blockPath: ['blockA'] }));
    model.upsertElement(value({ name: 'nestedVal', blockPath: ['blockA', 'blockB'] }));

    expect(model.getElementsAtBlockPath('', []).map((e) => e.name)).toEqual(['rootVal']);
    expect(model.getElementsAtBlockPath('', ['blockA']).map((e) => e.name)).toEqual(['blockVal']);
    expect(model.getElementsAtBlockPath('', ['blockA', 'blockB']).map((e) => e.name)).toEqual(['nestedVal']);
  });
});
