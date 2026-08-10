import { describe, expect, it } from 'vitest';
import { findEnclosingFunctionRange, findDeclarationLines } from '../src/bookmarks/autoBookmark';

describe('findEnclosingFunctionRange (関数本体らしい波括弧範囲の推定)', () => {
  it('finds the enclosing function body from a cursor line directly inside it', () => {
    const lines = ['void control_loop(void)', '{', '    int32_t hello = world;', '    return;', '}'];
    const range = findEnclosingFunctionRange(lines, 2);
    expect(range).toEqual({ startLine: 1, endLine: 4 });
  });

  it('skips past an if-block and finds the enclosing function body', () => {
    const lines = [
      'void control_loop(void)',
      '{',
      '    if (x > 0) {',
      '        int32_t hello = world;',
      '    }',
      '}'
    ];
    const range = findEnclosingFunctionRange(lines, 3);
    expect(range).toEqual({ startLine: 1, endLine: 5 });
  });

  it('skips past nested for/while blocks to find the enclosing function body', () => {
    const lines = [
      'void control_loop(void)',
      '{',
      '    for (int i = 0; i < 10; i++) {',
      '        while (busy) {',
      '            int32_t hello = world;',
      '        }',
      '    }',
      '}'
    ];
    const range = findEnclosingFunctionRange(lines, 4);
    expect(range).toEqual({ startLine: 1, endLine: 7 });
  });

  it('returns undefined when the cursor is not inside any braces', () => {
    const lines = ['int32_t global_var;', '// no function here'];
    expect(findEnclosingFunctionRange(lines, 0)).toBeUndefined();
  });
});

describe('findDeclarationLines (宣言らしい行の検出)', () => {
  it('matches a simple declaration-with-initializer line', () => {
    const lines = ['void f(void)', '{', '    int32_t hello = world * 100;', '    return;', '}'];
    const matches = findDeclarationLines(lines, { startLine: 1, endLine: 4 }, ['hello']);
    expect(matches).toEqual([{ elementName: 'hello', line: 2, lineText: '    int32_t hello = world * 100;' }]);
  });

  it('matches a plain declaration without an initializer', () => {
    const lines = ['{', '    int32_t hello;', '}'];
    const matches = findDeclarationLines(lines, { startLine: 0, endLine: 2 }, ['hello']);
    expect(matches).toEqual([{ elementName: 'hello', line: 1, lineText: '    int32_t hello;' }]);
  });

  it('does not treat a function call as a declaration', () => {
    const lines = ['{', '    do_something(hello);', '}'];
    const matches = findDeclarationLines(lines, { startLine: 0, endLine: 2 }, ['hello']);
    expect(matches).toEqual([]);
  });

  it('does not match a name that only appears as a substring of another identifier', () => {
    const lines = ['{', '    int32_t hello_world = 1;', '}'];
    const matches = findDeclarationLines(lines, { startLine: 0, endLine: 2 }, ['hello']);
    expect(matches).toEqual([]);
  });

  it('only searches within the given line range', () => {
    const lines = ['int32_t hello = 1; // outside range', '{', '    int32_t x;', '}'];
    const matches = findDeclarationLines(lines, { startLine: 1, endLine: 3 }, ['hello']);
    expect(matches).toEqual([]);
  });

  it('finds matches for multiple element names independently, skipping names with no match', () => {
    const lines = ['{', '    int32_t hello = 1;', '    int32_t world = 2;', '}'];
    const matches = findDeclarationLines(lines, { startLine: 0, endLine: 3 }, ['hello', 'not_declared', 'world']);
    expect(matches).toEqual([
      { elementName: 'hello', line: 1, lineText: '    int32_t hello = 1;' },
      { elementName: 'world', line: 2, lineText: '    int32_t world = 2;' }
    ]);
  });

  it('ignores a trailing line comment when checking for the terminating semicolon', () => {
    const lines = ['{', '    int32_t hello = 1; // comment', '}'];
    const matches = findDeclarationLines(lines, { startLine: 0, endLine: 2 }, ['hello']);
    expect(matches).toEqual([{ elementName: 'hello', line: 1, lineText: '    int32_t hello = 1; // comment' }]);
  });
});
