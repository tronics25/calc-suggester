import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Block, Component, Element, ProjectSettings } from './types';

export const CONFIG_DIR_NAME = '.calc-suggest';
export const ELEMENTS_FILE_NAME = 'elements.json';
export const BLOCKS_FILE_NAME = 'blocks.json';
export const SETTINGS_FILE_NAME = 'settings.json';

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'out', 'dist', '.vscode-test']);

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

export function componentFromDir(rootDir: string, dir: string): Component {
  const resolvedDir = path.resolve(dir);
  const resolvedRoot = path.resolve(rootDir);
  const id = resolvedDir === resolvedRoot ? '' : toPosix(path.relative(resolvedRoot, resolvedDir));
  const configFolderAbsPath = path.join(resolvedDir, CONFIG_DIR_NAME);
  return {
    id,
    configFolderAbsPath,
    elementsFilePath: path.join(configFolderAbsPath, ELEMENTS_FILE_NAME),
    blocksFilePath: path.join(configFolderAbsPath, BLOCKS_FILE_NAME)
  };
}

/** ワークスペース内を走査し、`.calc-suggest/` 直下フォルダを持つ全ディレクトリ（=コンポーネント）を探す。FR-29 */
export function findComponentDirs(rootDir: string): string[] {
  const results: string[] = [];
  const stack = [path.resolve(rootDir)];
  while (stack.length) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.isDirectory() && e.name === CONFIG_DIR_NAME)) {
      results.push(dir);
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name !== CONFIG_DIR_NAME && !SKIP_DIR_NAMES.has(e.name)) {
        stack.push(path.join(dir, e.name));
      }
    }
  }
  return results;
}

export function discoverComponents(rootDir: string): Component[] {
  const dirs = findComponentDirs(rootDir);
  const components = dirs.map((d) => componentFromDir(rootDir, d));
  if (!components.some((c) => c.id === '')) {
    // プロジェクトルートは常に既定コンポーネントとして扱う（設定フォルダが無くても論理上は存在）。FR-30
    components.push(componentFromDir(rootDir, rootDir));
  }
  return components;
}

/** フォルダを新規にコンポーネントとして登録する（設定フォルダを作成）。FR-28 */
export function registerComponent(rootDir: string, folderAbsPath: string): Component {
  const component = componentFromDir(rootDir, folderAbsPath);
  fs.mkdirSync(component.configFolderAbsPath, { recursive: true });
  if (!fs.existsSync(component.elementsFilePath)) {
    fs.writeFileSync(component.elementsFilePath, '[]\n', 'utf8');
  }
  return component;
}

/** 編集中ファイルから上位ディレクトリへ辿り、最も近いコンポーネントを解決する。FR-30 */
export function resolveNearestComponent(rootDir: string, filePath: string, components: Component[]): Component {
  const resolvedRoot = path.resolve(rootDir);
  let dir = path.resolve(path.dirname(filePath));
  const byId = new Map(components.map((c) => [c.id, c] as const));
  for (;;) {
    const relId = dir === resolvedRoot ? '' : toPosix(path.relative(resolvedRoot, dir));
    const found = byId.get(relId);
    if (found) return found;
    if (dir === resolvedRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return byId.get('') ?? componentFromDir(rootDir, rootDir);
}

export function loadElements(component: Component): Element[] {
  if (!fs.existsSync(component.elementsFilePath)) return [];
  const text = fs.readFileSync(component.elementsFilePath, 'utf8');
  if (!text.trim()) return [];
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) {
    throw new Error(`${component.elementsFilePath} の内容が不正です（配列である必要があります）`);
  }
  return data as Element[];
}

export function saveElements(component: Component, elements: Element[]): void {
  fs.mkdirSync(path.dirname(component.elementsFilePath), { recursive: true });
  fs.writeFileSync(component.elementsFilePath, JSON.stringify(elements, null, 2) + '\n', 'utf8');
}

/** コンポーネント内に定義されたコードブロック（入れ子可）の一覧を読み込む。ファイルが無ければ空。 */
export function loadBlocks(component: Component): Block[] {
  if (!fs.existsSync(component.blocksFilePath)) return [];
  const text = fs.readFileSync(component.blocksFilePath, 'utf8');
  if (!text.trim()) return [];
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) {
    throw new Error(`${component.blocksFilePath} の内容が不正です（配列である必要があります）`);
  }
  return data as Block[];
}

export function saveBlocks(component: Component, blocks: Block[]): void {
  fs.mkdirSync(path.dirname(component.blocksFilePath), { recursive: true });
  fs.writeFileSync(component.blocksFilePath, JSON.stringify(blocks, null, 2) + '\n', 'utf8');
}

export function loadProjectSettings(rootDir: string): ProjectSettings {
  const p = path.join(rootDir, CONFIG_DIR_NAME, SETTINGS_FILE_NAME);
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as ProjectSettings;
  } catch {
    return {};
  }
}

export function saveProjectSettings(rootDir: string, settings: ProjectSettings): void {
  const dir = path.join(rootDir, CONFIG_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SETTINGS_FILE_NAME), JSON.stringify(settings, null, 2) + '\n', 'utf8');
}
