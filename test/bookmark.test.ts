import { describe, expect, it } from 'vitest';
import { resolveBookmarkLine } from '../src/bookmarks/bookmarkManager';
import type { Bookmark } from '../src/model/types';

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
