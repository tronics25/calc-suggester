import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import type { AngleUnit, Element, MathFunctionKind } from '../model/types';
import { FORWARD_TRIG_KINDS, INVERSE_TRIG_KINDS, MATH_FUNCTION_KINDS } from '../model/types';
import { ALL_DATA_TYPES, type DataType } from '../model/dataTypes';
import { validateElement } from '../model/validation';
import type { ElementsTreeProvider, EditFieldTarget } from '../views/elementsTreeProvider';

async function promptText(prompt: string, initial: string): Promise<string | undefined> {
  return vscode.window.showInputBox({ prompt, value: initial });
}

async function promptNumber(prompt: string, initial: number): Promise<number | undefined> {
  const input = await vscode.window.showInputBox({
    prompt,
    value: String(initial),
    validateInput: (v) => (v.trim() === '' || Number.isNaN(Number(v)) ? '数値を入力してください' : undefined)
  });
  if (input === undefined) return undefined;
  return Number(input);
}

/** 戻り値: undefined = キャンセル, {value: undefined} = 空欄で確定(自動計算を使う), {value: number} = 数値で確定 */
async function promptOptionalNumber(
  prompt: string,
  initial: number | undefined
): Promise<{ value: number | undefined } | undefined> {
  const input = await vscode.window.showInputBox({
    prompt,
    value: initial !== undefined ? String(initial) : '',
    placeHolder: '空欄なら値域の中央値を自動的に使用',
    validateInput: (v) => (v.trim() !== '' && Number.isNaN(Number(v)) ? '数値を入力するか、空欄にしてください' : undefined)
  });
  if (input === undefined) return undefined;
  const trimmed = input.trim();
  return { value: trimmed === '' ? undefined : Number(trimmed) };
}

async function promptDataType(current: DataType): Promise<DataType | undefined> {
  const picked = await vscode.window.showQuickPick(ALL_DATA_TYPES, { placeHolder: `データ型を選択（現在: ${current}）` });
  return picked as DataType | undefined;
}

/**
 * ツリーの詳細行から、要素の1つのフィールドだけを直接編集する（フォーム全体を開かずに済む）。
 * 数値/文字列はInputBox、列挙値（データ型・数学関数）はQuickPickで編集する。
 */
export async function editField(model: ProjectModel, treeProvider: ElementsTreeProvider, target: EditFieldTarget): Promise<void> {
  const el = model.get(target.ownerName);
  if (!el) return;

  const updated = await buildUpdatedElement(el, target.field);
  if (!updated) return; // キャンセル、または対象外の組み合わせ

  const error = validateElement(updated);
  if (error) {
    void vscode.window.showErrorMessage(error);
    return;
  }

  model.upsertElement(updated);
  treeProvider.refresh();
}

async function buildUpdatedElement(el: Element, field: EditFieldTarget['field']): Promise<Element | undefined> {
  if (el.kind === 'value') {
    switch (field) {
      case 'unit': {
        const v = await promptText(`'${el.name}' の単位（無次元なら空欄）`, el.unit ?? '');
        if (v === undefined) return undefined;
        return { ...el, unit: v.trim() || undefined };
      }
      case 'rangeMin': {
        const v = await promptNumber(`'${el.name}' の値域 最小値`, el.range.min);
        if (v === undefined) return undefined;
        return { ...el, range: { ...el.range, min: v } };
      }
      case 'rangeMax': {
        const v = await promptNumber(`'${el.name}' の値域 最大値`, el.range.max);
        if (v === undefined) return undefined;
        return { ...el, range: { ...el.range, max: v } };
      }
      case 'dataType': {
        const v = await promptDataType(el.dataType);
        if (v === undefined) return undefined;
        return { ...el, dataType: v };
      }
      case 'scale': {
        const v = await promptNumber(`'${el.name}' のスケール係数`, el.scale);
        if (v === undefined) return undefined;
        return { ...el, scale: v };
      }
      case 'assumedValue': {
        const result = await promptOptionalNumber(`'${el.name}' の想定値（プレビュー用、値域内）`, el.assumedValue);
        if (result === undefined) return undefined;
        return { ...el, assumedValue: result.value };
      }
      default:
        return undefined;
    }
  }

  if (el.kind === 'formula') {
    switch (field) {
      case 'expression': {
        const v = await promptText(`'${el.name}' の計算式`, el.expression);
        if (v === undefined) return undefined;
        return { ...el, expression: v };
      }
      case 'requiredPrecision': {
        const v = await promptNumber(`'${el.name}' の要求精度（小数第何位まで）`, el.requiredPrecision);
        if (v === undefined) return undefined;
        return { ...el, requiredPrecision: Math.max(0, Math.round(v)) };
      }
      case 'unit': {
        const v = await promptText(`'${el.name}' の単位（無次元なら空欄）`, el.unit ?? '');
        if (v === undefined) return undefined;
        return { ...el, unit: v.trim() || undefined };
      }
      case 'preferredDataType': {
        const v = await promptDataType(el.preferredDataType);
        if (v === undefined) return undefined;
        return { ...el, preferredDataType: v };
      }
      default:
        return undefined;
    }
  }

  if (el.kind === 'function') {
    switch (field) {
      case 'mathFunction': {
        const picked = await vscode.window.showQuickPick([...MATH_FUNCTION_KINDS], {
          placeHolder: `数学関数を選択（現在: ${el.mathFunction}）`
        });
        if (picked === undefined) return undefined;
        return { ...el, mathFunction: picked as MathFunctionKind };
      }
      case 'argType': {
        const v = await promptDataType(el.argType);
        if (v === undefined) return undefined;
        return { ...el, argType: v };
      }
      case 'argUnit': {
        const v = await promptText(`'${el.name}' の引数の単位（無次元なら空欄）`, el.argUnit ?? '');
        if (v === undefined) return undefined;
        return { ...el, argUnit: v.trim() || undefined };
      }
      case 'argScale': {
        const v = await promptNumber(`'${el.name}' の引数の倍率`, el.argScale);
        if (v === undefined) return undefined;
        return { ...el, argScale: v };
      }
      case 'argRangeMin': {
        const v = await promptNumber(`'${el.name}' の引数の有効範囲 最小値`, el.argRange.min);
        if (v === undefined) return undefined;
        return { ...el, argRange: { ...el.argRange, min: v } };
      }
      case 'argRangeMax': {
        const v = await promptNumber(`'${el.name}' の引数の有効範囲 最大値`, el.argRange.max);
        if (v === undefined) return undefined;
        return { ...el, argRange: { ...el.argRange, max: v } };
      }
      case 'returnType': {
        const v = await promptDataType(el.returnType);
        if (v === undefined) return undefined;
        return { ...el, returnType: v };
      }
      case 'returnUnit': {
        const v = await promptText(`'${el.name}' の戻り値の単位（無次元なら空欄）`, el.returnUnit ?? '');
        if (v === undefined) return undefined;
        return { ...el, returnUnit: v.trim() || undefined };
      }
      case 'returnScale': {
        const v = await promptNumber(`'${el.name}' の戻り値の倍率`, el.returnScale);
        if (v === undefined) return undefined;
        return { ...el, returnScale: v };
      }
      case 'conversionFactor': {
        const result = await promptOptionalNumber(`'${el.name}' の変換係数（mathFunctionがconvertの場合のみ使用。real_output = real_input × 係数）`, el.conversionFactor);
        if (result === undefined) return undefined;
        return { ...el, conversionFactor: result.value };
      }
      case 'angleUnit': {
        const picked = await vscode.window.showQuickPick(['radian', 'degree'], {
          placeHolder: `角度の単位を選択（現在: ${el.angleUnit ?? 'radian'}）`
        });
        if (picked === undefined) return undefined;
        const angleUnit = picked as AngleUnit;
        // sin/cos/tanは引数側、asin/acos/atanは戻り値側に同じ文字列を併せて設定する
        // （表示・convert関数の自動選定でのマッチングのため）。もう片方は無次元のため未設定にする。
        if (FORWARD_TRIG_KINDS.includes(el.mathFunction)) {
          return { ...el, angleUnit, argUnit: angleUnit, returnUnit: undefined };
        }
        if (INVERSE_TRIG_KINDS.includes(el.mathFunction)) {
          return { ...el, angleUnit, returnUnit: angleUnit, argUnit: undefined };
        }
        return { ...el, angleUnit };
      }
      default:
        return undefined;
    }
  }

  return undefined;
}
