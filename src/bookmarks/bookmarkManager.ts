import * as path from 'node:path';
import type { Bookmark } from '../model/types';
import { toPosix } from '../model/store';

const NEARBY_RADIUS = 20;

export interface BookmarkResolution {
  line: number;
  resolved: boolean;
  /** 0=削除された(見つからない), 1=一意に特定, 2以上=複数一致（曖昧） */
  matchCount: number;
}

/**
 * ブックマークの自動補正（FR-23f/g）。記録済みのアンカー文字列をもとに、
 * まず元の行が一致しているか確認し、次に対象ファイル全体を再検索する。
 * 複数一致した場合は元の行に最も近い一意な候補があればそれを採用し、
 * 一意に特定できない場合は「未解決」とする。
 */
export function resolveBookmarkLine(lines: readonly string[], bookmark: Bookmark): BookmarkResolution {
  if (bookmark.line >= 0 && bookmark.line < lines.length && lines[bookmark.line] === bookmark.anchor) {
    return { line: bookmark.line, resolved: true, matchCount: 1 };
  }

  const allMatches: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === bookmark.anchor) allMatches.push(i);
  }

  if (allMatches.length === 0) {
    return { line: bookmark.line, resolved: false, matchCount: 0 };
  }
  if (allMatches.length === 1) {
    return { line: allMatches[0], resolved: true, matchCount: 1 };
  }

  const withDistance = allMatches
    .map((idx) => ({ idx, distance: Math.abs(idx - bookmark.line) }))
    .sort((a, b) => a.distance - b.distance);
  const closest = withDistance[0];
  const isUniqueClosest = withDistance.filter((m) => m.distance === closest.distance).length === 1;

  if (isUniqueClosest && closest.distance <= NEARBY_RADIUS) {
    return { line: closest.idx, resolved: true, matchCount: allMatches.length };
  }
  return { line: bookmark.line, resolved: false, matchCount: allMatches.length };
}

/** 再解決の結果を反映した新しいブックマークを返す（アンカー文字列は変えない）。 */
export function reresolveBookmark(lines: readonly string[], bookmark: Bookmark): Bookmark {
  const resolution = resolveBookmarkLine(lines, bookmark);
  return { ...bookmark, line: resolution.line, resolved: resolution.resolved };
}

/**
 * エディタ上でクリックした位置からブックマークを新規作成する（FR-23c/d/e）。
 * ファイルパスはプロジェクトルートからの相対パス（posix区切り）で記録する。
 */
export function createBookmark(rootDir: string, absFilePath: string, line: number, lineText: string): Bookmark {
  const relFile = toPosix(path.relative(rootDir, absFilePath));
  return { file: relFile, line, anchor: lineText, resolved: true };
}
