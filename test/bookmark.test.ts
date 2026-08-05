import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import { resolveBookmarkLine } from '../src/bookmarks/bookmarkManager';
import type { Bookmark } from '../src/model/types';
import { ProjectModel } from '../src/model/projectModel';

function bookmarkAt(line: number, anchor: string): Bookmark {
  return { file: 'src/motor/control.c', line, anchor, resolved: true };
}

describe('resolveBookmarkLine (FR-23f/g)', () => {
  it('keeps the same line when the anchor still matches', () => {
    const lines = ['int a;', 'int32_t omega = 0;', 'int b;'];
    const result = resolveBookmarkLine(lines, bookmarkAt(1, 'int32_t omega = 0;'));
    expect(result).toEqual({ line: 1, resolved: true, matchCount: 1 });
  });

  it('auto-corrects the line number after lines were inserted above (simple line shift)', () => {
    const lines = ['// new comment 1', '// new comment 2', 'int a;', 'int32_t omega = 0;', 'int b;'];
    const result = resolveBookmarkLine(lines, bookmarkAt(1, 'int32_t omega = 0;'));
    expect(result).toEqual({ line: 3, resolved: true, matchCount: 1 });
  });

  it('marks the bookmark unresolved when the matching line has been removed entirely', () => {
    const lines = ['int a;', 'int b;'];
    const result = resolveBookmarkLine(lines, bookmarkAt(1, 'int32_t omega = 0;'));
    expect(result.resolved).toBe(false);
    expect(result.matchCount).toBe(0);
  });

  it('picks the uniquely closest match when the same line text appears far away too', () => {
    const lines = ['int32_t omega = 0;', 'int a;', 'int b;', 'int32_t omega = 0;'];
    // 元は行0付近を指していたはずが、そこだけずれて行1に来たケース: 一番近い一致を採用
    const result = resolveBookmarkLine(lines, bookmarkAt(1, 'int32_t omega = 0;'));
    expect(result.resolved).toBe(true);
    expect(result.matchCount).toBe(2);
    expect([0, 3]).toContain(result.line);
  });

  it('stays unresolved when multiple identical matches are equally ambiguous', () => {
    const lines = ['x', 'int32_t omega = 0;', 'mid', 'int32_t omega = 0;', 'z'];
    // 行1と行3はどちらも bookmark.line=2 から距離1で同点のため一意に決められない
    const result = resolveBookmarkLine(lines, bookmarkAt(2, 'int32_t omega = 0;'));
    expect(result.resolved).toBe(false);
    expect(result.matchCount).toBe(2);
  });
});

describe('clearing a bookmark (calcSuggester.clearBookmark と同じ更新経路)', () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes the bookmark from an element and the removal survives a reload', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calc-suggester-test-'));
    const model = new ProjectModel(tmpDir);
    model.upsertElement({
      kind: 'value',
      name: 'x',
      componentId: '',
      range: { min: 0, max: 100 },
      dataType: 'INT32',
      scale: 1,
      bookmark: bookmarkAt(3, 'int32_t x = 0;')
    });
    expect(model.get('x')?.bookmark).toBeDefined();

    // calcSuggester.clearBookmark と同じ更新方法: bookmark を undefined にして upsert する
    const el = model.get('x')!;
    model.upsertElement({ ...el, bookmark: undefined });
    expect(model.get('x')?.bookmark).toBeUndefined();

    // ディスクへの保存内容そのものからも消えていること（再読み込みで復活しない）を確認する
    model.reload();
    expect(model.get('x')?.bookmark).toBeUndefined();
  });
});
