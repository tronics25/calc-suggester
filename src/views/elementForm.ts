import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { AngleUnit, BlockVisibility, Component, Element, ElementKind, MathFunctionKind } from '../model/types';
import type { DataType } from '../model/dataTypes';
import { ALL_DATA_TYPES, dataTypeRange } from '../model/dataTypes';
import { FORWARD_TRIG_KINDS, INVERSE_TRIG_KINDS, MATH_FUNCTION_ALIASES, MATH_FUNCTION_KINDS, UNITLESS_KINDS } from '../model/types';
import { isValidCIdentifier, validateElement } from '../model/validation';

export interface ElementFormOptions {
  mode: 'create' | 'edit';
  /** create時: 未登録要素からその場で登録する場合の初期名・種別候補 */
  initialName?: string;
  initialKind?: ElementKind;
  element?: Element;
  defaultComponentId: string;
  /** create時: 特定のコードブロックの中に直接追加する場合の初期ブロック名 */
  defaultBlockName?: string;
  /** create時: 特定のコードブロックの中に直接追加する場合の初期公開範囲 */
  defaultVisibility?: BlockVisibility;
}

function nonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function dataTypeOptions(selected: DataType | undefined): string {
  return ALL_DATA_TYPES.map((t) => `<option value="${t}" ${t === selected ? 'selected' : ''}>${t}</option>`).join('');
}

function mathFunctionOptions(selected: MathFunctionKind | undefined): string {
  return MATH_FUNCTION_KINDS.map((k) => `<option value="${k}" ${k === selected ? 'selected' : ''}>${k}</option>`).join('');
}

/** sin/cos/tan/asin/acos/atan用の角度単位（radian/degree）選択肢。 */
function angleUnitOptions(selected: AngleUnit): string {
  const units: AngleUnit[] = ['radian', 'degree'];
  return units.map((u) => `<option value="${u}" ${u === selected ? 'selected' : ''}>${u}</option>`).join('');
}

/**
 * 各データ型が表現できるフルレンジ（引数の有効範囲の初期値として使う）。
 * INT64/UINT64の境界値はJavaScriptのNumberで正確に表現できないが、有効範囲自体が
 * もともとnumberベースの近似値であるため（Range型）、ここでも同様にNumber変換で扱う。
 */
function dataTypeFullRanges(): Record<DataType, { min: number; max: number }> {
  const result = {} as Record<DataType, { min: number; max: number }>;
  for (const t of ALL_DATA_TYPES) {
    const r = dataTypeRange(t);
    result[t] = { min: Number(r.min), max: Number(r.max) };
  }
  return result;
}

function componentOptions(components: Component[], selected: string): string {
  return components
    .map((c) => c.id)
    .sort()
    .map((id) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${id === '' ? '(プロジェクトルート)' : esc(id)}</option>`)
    .join('');
}

/** コンポーネントごとの、登録済みコードブロック名一覧（入れ子不可、コンポーネント直下のみ）。 */
function buildBlockNamesByComponent(model: ProjectModel): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const component of model.getComponents()) {
    result[component.id] = [...model.getComponentBlocks(component.id)].map((b) => b.name).sort((a, b) => a.localeCompare(b));
  }
  return result;
}

/** 計算式の入力補完（FR-07, AC-09）の候補一覧。登録済みの値/式/関数名に加え、数学関数の記法(sin, sqrt等)・円周率定数も含める。 */
function buildAutocompleteCandidates(model: ProjectModel): { name: string; kind: string }[] {
  const candidates: { name: string; kind: string }[] = [];
  for (const el of model.getAllElements()) {
    if (el.kind === 'value') candidates.push({ name: el.name, kind: '値' });
    else if (el.kind === 'formula') candidates.push({ name: el.name, kind: '式' });
    else if (el.kind === 'function') candidates.push({ name: el.name, kind: '関数' });
  }
  for (const alias of Object.keys(MATH_FUNCTION_ALIASES)) {
    candidates.push({ name: alias, kind: '数学関数' });
  }
  candidates.push({ name: 'PI', kind: '定数' });
  return candidates;
}

function renderHtml(webview: vscode.Webview, model: ProjectModel, options: ElementFormOptions): string {
  const csp = webview.cspSource;
  const n = nonce();
  const el = options.element;
  const kind = el?.kind ?? options.initialKind ?? 'value';
  const name = el?.name ?? options.initialName ?? '';
  const componentId = el?.componentId ?? options.defaultComponentId;
  const blockName = el?.blockName ?? options.defaultBlockName ?? '';
  const visibility = el?.visibility ?? options.defaultVisibility ?? 'private';
  const isEdit = options.mode === 'edit';
  const blockNamesByComponent = buildBlockNamesByComponent(model);
  const DATA_TYPE_FULL_RANGES = dataTypeFullRanges();

  const value = el?.kind === 'value' ? el : undefined;
  const formula = el?.kind === 'formula' ? el : undefined;
  const fn = el?.kind === 'function' ? el : undefined;

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${n}';">
<style>
  body { font-family: var(--vscode-font-family); padding: 12px 16px; color: var(--vscode-foreground); }
  label { display: block; margin-top: 10px; font-size: 12px; opacity: 0.85; }
  input[type=text], input[type=number], select, textarea {
    width: 100%; box-sizing: border-box; padding: 4px 6px; margin-top: 2px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent);
  }
  textarea { min-height: 60px; font-family: var(--vscode-editor-font-family); }
  .row { display: flex; gap: 12px; }
  .row > div { flex: 1; }
  fieldset { border: 1px solid var(--vscode-panel-border); margin-top: 14px; border-radius: 4px; }
  legend { padding: 0 6px; }
  .kindSection { display: none; }
  .kindSection.active { display: block; }
  #actions { margin-top: 16px; display: flex; gap: 8px; }
  button {
    padding: 6px 14px; border: none; border-radius: 2px; cursor: pointer;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
  }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  #error { color: var(--vscode-errorForeground); margin-top: 8px; white-space: pre-wrap; }
  .autocomplete-wrap { position: relative; }
  .autocomplete-list {
    position: absolute; z-index: 10; left: 0; right: 0; top: 100%;
    background: var(--vscode-editorSuggestWidget-background, var(--vscode-editor-background));
    border: 1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-panel-border));
    max-height: 160px; overflow-y: auto; display: none; border-radius: 0 0 3px 3px;
  }
  .autocomplete-item { padding: 3px 8px; cursor: pointer; display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
  .autocomplete-item.active, .autocomplete-item:hover {
    background: var(--vscode-editorSuggestWidget-selectedBackground, var(--vscode-list-activeSelectionBackground));
  }
  .autocomplete-kind { opacity: 0.65; }
</style>
</head>
<body>
  <h2>${isEdit ? '要素を編集' : '要素を追加'}</h2>

  <label>要素名（C言語の識別子として有効な名前）</label>
  <input type="text" id="name" value="${esc(name)}" ${isEdit ? 'readonly' : ''} />

  <label>種別</label>
  <select id="kind" ${isEdit ? 'disabled' : ''}>
    <option value="value" ${kind === 'value' ? 'selected' : ''}>値</option>
    <option value="formula" ${kind === 'formula' ? 'selected' : ''}>式</option>
    <option value="function" ${kind === 'function' ? 'selected' : ''}>関数</option>
  </select>

  <label>コンポーネント</label>
  <select id="componentId">${componentOptions(model.getComponents(), componentId)}</select>

  <label>所属ブロック（コードブロックの中に直接登録する場合に選択）</label>
  <select id="blockName"></select>

  <label>公開範囲（所属ブロックを選んだ場合のみ有効。Publicはコンポーネント内のどの式からも参照可能、Privateは同じブロックの中からのみ参照可能）</label>
  <select id="visibility">
    <option value="public" ${visibility === 'public' ? 'selected' : ''}>Public</option>
    <option value="private" ${visibility === 'private' ? 'selected' : ''}>Private</option>
  </select>

  <fieldset id="section-value" class="kindSection">
    <legend>値</legend>
    <label>単位（無次元の場合は空欄）</label>
    <input type="text" id="v-unit" value="${esc(value?.unit ?? '')}" />
    <div class="row">
      <div><label>値域 最小</label><input type="number" id="v-min" value="${value?.range.min ?? 0}" /></div>
      <div><label>値域 最大</label><input type="number" id="v-max" value="${value?.range.max ?? 100}" /></div>
    </div>
    <label>データ型</label>
    <select id="v-dataType">${dataTypeOptions(value?.dataType ?? 'INT32')}</select>
    <label>スケール係数</label>
    <input type="number" id="v-scale" value="${value?.scale ?? 1}" step="any" />
    <label>想定値（プレビュー用、値域内。任意項目、空欄なら値域の中央値を使用）</label>
    <input type="number" id="v-assumedValue" value="${value?.assumedValue ?? ''}" step="any" placeholder="（空欄可）値域の中央値を使用" />
  </fieldset>

  <fieldset id="section-formula" class="kindSection">
    <legend>式</legend>
    <label>計算式（例: sqrt(x^2 + y^2) * omega。入力中に要素名・関数名を補完候補として表示します）</label>
    <div class="autocomplete-wrap">
      <textarea id="f-expression">${esc(formula?.expression ?? '')}</textarea>
      <div class="autocomplete-list" id="f-expression-suggest"></div>
    </div>
    <div class="row">
      <div><label>要求精度（小数第何位まで）</label><input type="number" id="f-precision" value="${formula?.requiredPrecision ?? 6}" min="0" /></div>
      <div><label>単位（無次元の場合は空欄）</label><input type="text" id="f-unit" value="${esc(formula?.unit ?? '')}" /></div>
    </div>
    <label>希望データ型</label>
    <select id="f-dataType">${dataTypeOptions(formula?.preferredDataType ?? 'INT32')}</select>
  </fieldset>

  <fieldset id="section-function" class="kindSection">
    <legend>関数</legend>
    <label>対応する数学関数</label>
    <select id="fn-mathFunction">${mathFunctionOptions(fn?.mathFunction ?? 'sqrt')}</select>
    <div class="row">
      <div><label>引数の型</label><select id="fn-argType">${dataTypeOptions(fn?.argType ?? 'INT32')}</select></div>
      <div id="fn-argUnit-wrap"><label>引数の単位（任意）</label><input type="text" id="fn-argUnit" value="${esc(fn?.argUnit ?? '')}" /></div>
      <div id="fn-argAngleUnit-wrap" style="display:none">
        <label>引数の角度単位</label>
        <select id="fn-argAngleUnit">${angleUnitOptions(fn?.angleUnit ?? 'radian')}</select>
      </div>
      <div id="fn-argUnitless-note" style="display:none"><label>引数の単位</label><div>(無次元)</div></div>
    </div>
    <div class="row">
      <div><label>引数の倍率</label><input type="number" id="fn-argScale" value="${fn?.argScale ?? 1}" step="any" /></div>
      <div><label>引数の有効範囲 最小</label><input type="number" id="fn-argMin" value="${fn?.argRange.min ?? DATA_TYPE_FULL_RANGES.INT32.min}" /></div>
      <div><label>引数の有効範囲 最大</label><input type="number" id="fn-argMax" value="${fn?.argRange.max ?? DATA_TYPE_FULL_RANGES.INT32.max}" /></div>
    </div>
    <div class="row">
      <div><label>戻り値の型</label><select id="fn-returnType">${dataTypeOptions(fn?.returnType ?? 'INT32')}</select></div>
      <div id="fn-returnUnit-wrap"><label>戻り値の単位（任意）</label><input type="text" id="fn-returnUnit" value="${esc(fn?.returnUnit ?? '')}" /></div>
      <div id="fn-returnAngleUnit-wrap" style="display:none">
        <label>戻り値の角度単位</label>
        <select id="fn-returnAngleUnit">${angleUnitOptions(fn?.angleUnit ?? 'radian')}</select>
      </div>
      <div id="fn-returnUnitless-note" style="display:none"><label>戻り値の単位</label><div>(無次元)</div></div>
      <div><label>戻り値の倍率</label><input type="number" id="fn-returnScale" value="${fn?.returnScale ?? 1}" step="any" /></div>
    </div>
    <label>変換係数（数学関数が「convert」の場合のみ使用。任意項目。real_output = real_input × 係数）</label>
    <input type="number" id="fn-conversionFactor" value="${fn?.conversionFactor ?? ''}" step="any" placeholder="（convert以外は空欄でよい）" />
  </fieldset>

  <div id="error"></div>
  <div id="actions">
    <button id="save">保存</button>
    <button id="cancel" class="secondary">キャンセル</button>
  </div>

<script nonce="${n}">
  const vscode = acquireVsCodeApi();

  // --- 入力補完（FR-07, AC-09） ---
  const AUTOCOMPLETE_CANDIDATES = ${JSON.stringify(buildAutocompleteCandidates(model))};

  // --- 三角関数の角度単位選択（sin/cos/tanは引数、asin/acos/atanは戻り値がradian/degree選択式） ---
  // --- sqrt/absは引数・戻り値とも単位欄自体を持たない（常に無次元） ---
  const FORWARD_TRIG_KINDS = ${JSON.stringify(FORWARD_TRIG_KINDS)};
  const INVERSE_TRIG_KINDS = ${JSON.stringify(INVERSE_TRIG_KINDS)};
  const UNITLESS_KINDS = ${JSON.stringify(UNITLESS_KINDS)};
  function updateFunctionKindUI() {
    const mf = document.getElementById('fn-mathFunction').value;
    const isForward = FORWARD_TRIG_KINDS.includes(mf);
    const isInverse = INVERSE_TRIG_KINDS.includes(mf);
    const isUnitless = UNITLESS_KINDS.includes(mf);
    document.getElementById('fn-argUnit-wrap').style.display = isForward || isInverse || isUnitless ? 'none' : '';
    document.getElementById('fn-argAngleUnit-wrap').style.display = isForward ? '' : 'none';
    document.getElementById('fn-argUnitless-note').style.display = isUnitless ? '' : 'none';
    document.getElementById('fn-returnUnit-wrap').style.display = isForward || isInverse || isUnitless ? 'none' : '';
    document.getElementById('fn-returnAngleUnit-wrap').style.display = isInverse ? '' : 'none';
    document.getElementById('fn-returnUnitless-note').style.display = isUnitless ? '' : 'none';
  }
  document.getElementById('fn-mathFunction').addEventListener('change', updateFunctionKindUI);
  updateFunctionKindUI();

  // --- 引数の有効範囲を、引数の型に応じて自動補完する ---
  // 型を選び直すたびにその型のフルレンジへ更新する（LUT実装等で範囲を制限したい場合は、
  // 補完後に手動で狭めればよい）。既存要素の編集を開いた直後（型を触っていない間）は、
  // 保存済みの値をそのまま尊重し上書きしない。
  const DATA_TYPE_FULL_RANGES = ${JSON.stringify(DATA_TYPE_FULL_RANGES)};
  document.getElementById('fn-argType').addEventListener('change', () => {
    const r = DATA_TYPE_FULL_RANGES[document.getElementById('fn-argType').value];
    if (!r) return;
    document.getElementById('fn-argMin').value = r.min;
    document.getElementById('fn-argMax').value = r.max;
  });

  // --- 所属ブロック選択（コンポーネントごとの選択肢。コンポーネント変更時に選択肢を差し替える） ---
  const BLOCK_NAMES_BY_COMPONENT = ${JSON.stringify(blockNamesByComponent)};
  const INITIAL_BLOCK_NAME = ${JSON.stringify(blockName)};

  function updateVisibilityEnabled() {
    const inBlock = document.getElementById('blockName').value !== '';
    document.getElementById('visibility').disabled = !inBlock;
  }

  // ブロックはコンポーネントごとに別物なので、コンポーネントを切り替えたら「ブロックの外」に戻す。
  // 初回描画時だけは、編集対象の要素が実際に属している所属ブロック（INITIAL_BLOCK_NAME）を選択状態にする。
  function updateBlockNameOptions(desiredValue) {
    const componentId = document.getElementById('componentId').value;
    const select = document.getElementById('blockName');
    const names = BLOCK_NAMES_BY_COMPONENT[componentId] || [];
    select.innerHTML = '';
    const outOfBlockOpt = document.createElement('option');
    outOfBlockOpt.value = '';
    outOfBlockOpt.textContent = '（ブロックの外）';
    select.appendChild(outOfBlockOpt);
    for (const blockName of names) {
      const opt = document.createElement('option');
      opt.value = blockName;
      opt.textContent = blockName;
      select.appendChild(opt);
    }
    select.value = [...select.options].some((o) => o.value === desiredValue) ? desiredValue : '';
    updateVisibilityEnabled();
  }
  document.getElementById('componentId').addEventListener('change', () => updateBlockNameOptions(''));
  document.getElementById('blockName').addEventListener('change', updateVisibilityEnabled);
  updateBlockNameOptions(INITIAL_BLOCK_NAME);

  function setupAutocomplete(textareaId, listId) {
    const textarea = document.getElementById(textareaId);
    const list = document.getElementById(listId);
    let activeIndex = -1;
    let currentMatches = [];
    let wordStart = 0;

    function currentWordEnd() {
      return textarea.selectionStart;
    }

    function computeWordStart(end) {
      let start = end;
      while (start > 0 && /[A-Za-z0-9_]/.test(textarea.value[start - 1])) start--;
      return start;
    }

    function hide() {
      list.style.display = 'none';
      list.innerHTML = '';
      activeIndex = -1;
      currentMatches = [];
    }

    function render() {
      list.innerHTML = '';
      currentMatches.forEach((c, i) => {
        const item = document.createElement('div');
        item.className = 'autocomplete-item' + (i === activeIndex ? ' active' : '');
        const nameSpan = document.createElement('span');
        nameSpan.textContent = c.name;
        const kindSpan = document.createElement('span');
        kindSpan.className = 'autocomplete-kind';
        kindSpan.textContent = c.kind;
        item.appendChild(nameSpan);
        item.appendChild(kindSpan);
        item.addEventListener('mousedown', (e) => {
          e.preventDefault();
          applySuggestion(c.name);
        });
        list.appendChild(item);
      });
      list.style.display = currentMatches.length > 0 ? 'block' : 'none';
    }

    function applySuggestion(name) {
      const end = currentWordEnd();
      const value = textarea.value;
      textarea.value = value.slice(0, wordStart) + name + value.slice(end);
      const newPos = wordStart + name.length;
      textarea.selectionStart = textarea.selectionEnd = newPos;
      hide();
      textarea.focus();
    }

    function updateSuggestions() {
      const end = currentWordEnd();
      wordStart = computeWordStart(end);
      const word = textarea.value.slice(wordStart, end);
      if (!word) {
        hide();
        return;
      }
      const lower = word.toLowerCase();
      currentMatches = AUTOCOMPLETE_CANDIDATES.filter((c) => c.name.toLowerCase().startsWith(lower)).slice(0, 20);
      activeIndex = currentMatches.length > 0 ? 0 : -1;
      render();
    }

    textarea.addEventListener('input', updateSuggestions);
    textarea.addEventListener('click', updateSuggestions);
    textarea.addEventListener('keydown', (e) => {
      if (list.style.display !== 'block') return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIndex = Math.min(activeIndex + 1, currentMatches.length - 1);
        render();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIndex = Math.max(activeIndex - 1, 0);
        render();
      } else if ((e.key === 'Enter' || e.key === 'Tab') && activeIndex >= 0) {
        e.preventDefault();
        applySuggestion(currentMatches[activeIndex].name);
      } else if (e.key === 'Escape') {
        hide();
      }
    });
    textarea.addEventListener('blur', () => {
      // クリックでの選択を先に処理させるため少し遅延させてから閉じる
      setTimeout(hide, 150);
    });
  }

  setupAutocomplete('f-expression', 'f-expression-suggest');

  const kindSelect = document.getElementById('kind');
  function updateSections() {
    for (const k of ['value','formula','function']) {
      document.getElementById('section-' + k).classList.toggle('active', kindSelect.value === k);
    }
  }
  kindSelect.addEventListener('change', updateSections);
  updateSections();

  // 式の入力が「name = 式」の形になっており、要素名が未入力の場合は、
  // name部分を要素名として自動的に採用する（式部分だけを実際の計算式として扱う）。
  // 注意: このコード全体が renderHtml() 側の外側テンプレートリテラル(バッククォート)に
  // 埋め込まれた「文字列」であるため、\s 等の非対応エスケープシーケンスはコンパイル時に
  // バックスラッシュごと消えてしまう（\s → s）。ブラウザ側で正しい正規表現として復元されるよう、
  // ここでは \\s のように二重にエスケープする必要がある（実際にこの箇所で1度発生した不具合）。
  function extractNameFromAssignment(expression) {
    const m = expression.match(/^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*([^=].*)$/s);
    if (!m) return undefined;
    return { name: m[1], expression: m[2].trim() };
  }

  // 要素名欄が空のうちは、抽出結果をプレースホルダとしてその場でプレビュー表示する（保存時に確定させる）。
  const nameField = document.getElementById('name');
  const formulaExprTextarea = document.getElementById('f-expression');
  function updateNamePlaceholderFromExpression() {
    if (kindSelect.value !== 'formula' || nameField.value.trim() !== '') return;
    const extracted = extractNameFromAssignment(formulaExprTextarea.value);
    nameField.placeholder = extracted ? '（自動検出: ' + extracted.name + '）' : '';
  }
  formulaExprTextarea.addEventListener('input', updateNamePlaceholderFromExpression);
  kindSelect.addEventListener('change', updateNamePlaceholderFromExpression);
  updateNamePlaceholderFromExpression();

  document.getElementById('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));

  document.getElementById('save').addEventListener('click', () => {
    const kind = kindSelect.value;
    let name = document.getElementById('name').value.trim();
    const componentId = document.getElementById('componentId').value;
    const blockNameValue = document.getElementById('blockName').value;
    const blockName = blockNameValue === '' ? undefined : blockNameValue;
    const visibility = blockName === undefined ? undefined : document.getElementById('visibility').value;

    if (kind === 'formula' && name === '') {
      const exprField = document.getElementById('f-expression');
      const extracted = extractNameFromAssignment(exprField.value);
      if (extracted) {
        name = extracted.name;
        document.getElementById('name').value = name;
        exprField.value = extracted.expression;
      }
    }

    let payload = { kind, name, componentId, blockName, visibility };

    if (kind === 'value') {
      const assumedValueRaw = document.getElementById('v-assumedValue').value.trim();
      payload = Object.assign(payload, {
        unit: document.getElementById('v-unit').value.trim() || undefined,
        range: { min: Number(document.getElementById('v-min').value), max: Number(document.getElementById('v-max').value) },
        dataType: document.getElementById('v-dataType').value,
        scale: Number(document.getElementById('v-scale').value),
        assumedValue: assumedValueRaw === '' ? undefined : Number(assumedValueRaw)
      });
    } else if (kind === 'formula') {
      payload = Object.assign(payload, {
        expression: document.getElementById('f-expression').value,
        requiredPrecision: Number(document.getElementById('f-precision').value),
        unit: document.getElementById('f-unit').value.trim() || undefined,
        preferredDataType: document.getElementById('f-dataType').value
      });
    } else if (kind === 'function') {
      const conversionFactorRaw = document.getElementById('fn-conversionFactor').value.trim();
      const mathFunction = document.getElementById('fn-mathFunction').value;
      const isForwardTrig = FORWARD_TRIG_KINDS.includes(mathFunction);
      const isInverseTrig = INVERSE_TRIG_KINDS.includes(mathFunction);
      const isUnitless = UNITLESS_KINDS.includes(mathFunction);
      // sin/cos/tanは引数側、asin/acos/atanは戻り値側がradian/degreeの選択式（もう片方は無次元）。
      // sqrt/absは引数・戻り値とも常に無次元（単位欄自体を持たない）。
      let angleUnit;
      let argUnit;
      let returnUnit;
      if (isForwardTrig) {
        angleUnit = document.getElementById('fn-argAngleUnit').value;
        argUnit = angleUnit;
        returnUnit = undefined;
      } else if (isInverseTrig) {
        angleUnit = document.getElementById('fn-returnAngleUnit').value;
        argUnit = undefined;
        returnUnit = angleUnit;
      } else if (isUnitless) {
        angleUnit = undefined;
        argUnit = undefined;
        returnUnit = undefined;
      } else {
        angleUnit = undefined;
        argUnit = document.getElementById('fn-argUnit').value.trim() || undefined;
        returnUnit = document.getElementById('fn-returnUnit').value.trim() || undefined;
      }
      payload = Object.assign(payload, {
        mathFunction,
        argType: document.getElementById('fn-argType').value,
        argUnit,
        argScale: Number(document.getElementById('fn-argScale').value),
        argRange: { min: Number(document.getElementById('fn-argMin').value), max: Number(document.getElementById('fn-argMax').value) },
        returnType: document.getElementById('fn-returnType').value,
        returnUnit,
        returnScale: Number(document.getElementById('fn-returnScale').value),
        conversionFactor: conversionFactorRaw === '' ? undefined : Number(conversionFactorRaw),
        angleUnit
      });
    }

    vscode.postMessage({ type: 'save', payload });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'error') {
      document.getElementById('error').textContent = msg.message;
    }
  });
</script>
</body>
</html>`;
}

export function openElementForm(
  panelContext: vscode.ExtensionContext,
  model: ProjectModel,
  onSaved: (name: string) => void,
  options: ElementFormOptions
): void {
  const panel = vscode.window.createWebviewPanel(
    'calcSuggester.elementForm',
    options.mode === 'edit' ? `要素を編集: ${options.element?.name}` : '要素を追加',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  panelContext.subscriptions.push(panel);

  panel.webview.html = renderHtml(panel.webview, model, options);

  panel.webview.onDidReceiveMessage((msg: { type: string; payload?: Record<string, unknown> }) => {
    if (msg.type === 'cancel') {
      panel.dispose();
      return;
    }
    if (msg.type !== 'save' || !msg.payload) return;

    const payload = msg.payload as { kind: ElementKind; name: string; componentId: string } & Record<string, unknown>;
    const name = String(payload.name || '').trim();

    if (!name) {
      panel.webview.postMessage({ type: 'error', message: '要素名を入力してください。' });
      return;
    }
    if (!isValidCIdentifier(name)) {
      panel.webview.postMessage({
        type: 'error',
        message: '要素名はC言語の識別子として有効な名前にしてください（英数字とアンダースコア、先頭は数字不可、予約語不可）。'
      });
      return;
    }
    if (options.mode === 'create') {
      const conflict = model.checkNameConflict(name);
      if (conflict) {
        panel.webview.postMessage({
          type: 'error',
          message: `要素名 '${name}' は既にコンポーネント '${conflict.existingComponentId || '(プロジェクトルート)'}' の${conflict.existingKind}要素として登録されています。既存のものを再利用してください（FR-13）。`
        });
        return;
      }
    }

    try {
      const element = buildElement(payload, name, options.mode === 'edit' ? options.element : undefined);
      const validationError = validateElement(element);
      if (validationError) {
        panel.webview.postMessage({ type: 'error', message: validationError });
        return;
      }
      model.upsertElement(element);

      if (element.kind === 'formula') {
        const cycle = model.detectFormulaCycle();
        if (cycle && cycle.includes(name)) {
          void vscode.window.showErrorMessage(`式が循環参照しています（保存はされています）: ${cycle.join(' -> ')}（FR-09）`);
        }
      }

      onSaved(name);
      panel.dispose();
    } catch (e) {
      panel.webview.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }, undefined, panelContext.subscriptions);
}

function buildElement(payload: Record<string, unknown>, name: string, existing?: Element): Element {
  const componentId = String(payload.componentId ?? '');
  const kind = payload.kind as ElementKind;
  // 編集時は、フォームに項目の無い bookmark（ブックマーク）・generationState（コード提案の生成状態）を
  // 元の要素からそのまま引き継ぐ（編集の副作用で消してしまわないようにする）。
  const bookmark = existing?.bookmark;
  const blockName = typeof payload.blockName === 'string' && payload.blockName !== '' ? payload.blockName : undefined;
  const visibility = blockName !== undefined ? (payload.visibility as BlockVisibility | undefined) : undefined;

  if (kind === 'value') {
    return {
      kind: 'value',
      name,
      componentId,
      bookmark,
      blockName,
      visibility,
      unit: payload.unit as string | undefined,
      range: payload.range as { min: number; max: number },
      dataType: payload.dataType as DataType,
      scale: Number(payload.scale),
      assumedValue: payload.assumedValue === undefined ? undefined : Number(payload.assumedValue)
    };
  }
  if (kind === 'formula') {
    return {
      kind: 'formula',
      name,
      componentId,
      bookmark,
      blockName,
      visibility,
      expression: String(payload.expression ?? ''),
      requiredPrecision: Number(payload.requiredPrecision),
      unit: payload.unit as string | undefined,
      preferredDataType: payload.preferredDataType as DataType,
      generationState: existing?.kind === 'formula' ? existing.generationState : undefined
    };
  }
  if (kind === 'function') {
    return {
      kind: 'function',
      name,
      componentId,
      bookmark,
      blockName,
      visibility,
      mathFunction: payload.mathFunction as MathFunctionKind,
      argType: payload.argType as DataType,
      argUnit: payload.argUnit as string | undefined,
      argScale: Number(payload.argScale),
      argRange: payload.argRange as { min: number; max: number },
      returnType: payload.returnType as DataType,
      returnUnit: payload.returnUnit as string | undefined,
      returnScale: Number(payload.returnScale),
      conversionFactor: payload.conversionFactor === undefined ? undefined : Number(payload.conversionFactor),
      angleUnit: payload.angleUnit as AngleUnit | undefined
    };
  }
  throw new Error(`不明な種別です: ${String(kind)}`);
}
