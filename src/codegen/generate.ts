import { parseExpression, ParseError } from '../parser/parser';
import type { Expr } from '../parser/ast';
import { analyzeExpr, type ElementLookup } from '../parser/analyze';
import { checkScopeViolations, type ScopeViolation } from '../parser/scopeCheck';
import type { Element, FormulaElement, FunctionElement, ProjectSettings, Range, UnregisteredElement } from '../model/types';
import { effectiveAssumedValue, isReferenceVisible } from '../model/types';
import type { DataType } from '../model/dataTypes';
import { C_TYPE_NAMES } from '../model/dataTypes';
import { Fraction } from './fraction';
import { PlanError, planFormula, planFormulaDecomposed, type FunctionAmbiguity, type PlanContext } from './scalePlan';
import { EvalError, evaluateFormulaWithOverrides } from '../eval/evaluate';
import { collectLeafValueNames } from '../eval/collectInputs';

/** generateCode が要求する最小限のプロジェクトモデル操作の集合（ProjectModel はこれを満たす）。 */
export interface GenerateModel extends ElementLookup {
  getAllElements(): Element[];
  detectFormulaCycle(): string[] | undefined;
  getExpression(name: string): string;
  getSettings(): ProjectSettings;
}

/** 既定の（<stdint.h>準拠の）型名にプロジェクト設定の上書きをマージした、生成コードで使う型名一式を作る。 */
function resolveTypeNames(settings: ProjectSettings): Record<DataType, string> {
  return { ...C_TYPE_NAMES, ...settings.typeNames };
}

export interface PreviewInput {
  name: string;
  unit?: string;
  range: Range;
  /** 現在の想定値（未設定なら値域の中央値）。コード提案画面のライブ入力欄の初期値に使う。 */
  value: number;
}

/**
 * ある1箇所の関数呼び出しについて、自動選定の代わりに特定の関数要素を強制的に使わせるための指定。
 * 「複数案」のうち1つを選んで再計算（ライブ入力によるプレビュー再計算）する際に、
 * generateCodeへ再度渡す（scalePlan.tsのPlanContext.forcedFunctionChoiceとしてそのまま使われる）。
 */
export interface ForcedFunctionChoice {
  callSiteIndex: number;
  functionName: string;
}

/**
 * 「複数案」のうちの1つ（プライマリ案以外）。ある1箇所の関数呼び出しについて、
 * 条件を満たす別の登録済み関数要素を使った場合のコード・プレビューをまとめたもの。
 * inputs（末端の値要素一覧）はプライマリ案と変わらないため持たない。
 */
export interface GenerateAlternative {
  /** 何が違うかを説明する短いラベル（例: "atan(x) に atan_i64 を使用"）。 */
  label: string;
  statement: string;
  resultType: DataType;
  resultScale: string;
  previewValue?: number;
  previewError?: string;
  fixedPointRawValue?: string;
  fixedPointPreviewValue?: number;
  fixedPointPreviewError?: string;
  hasZeroDivisionGuard: boolean;
  unitConversionsInserted: string[];
  /** この代替案を選んだ状態でライブ入力の再計算(recompute)を行う際に、generateCodeへ再度渡す指定。 */
  forcedChoice: ForcedFunctionChoice;
}

export interface GenerateSuccess {
  status: 'ok';
  formulaName: string;
  /** エディタへ挿入するC言語の1文（例: `int32_t omega = ...;`） */
  statement: string;
  resultType: DataType;
  /** シリアライズされたスケール（分数"分子/分母"）。生成状態(FormulaGenerationState)として保存する想定 */
  resultScale: string;
  typeDiff?: { preferred: DataType; actual: DataType };
  /** 仕様上の（実数ベースの）計算結果。固定小数点演算による丸め・切り捨ての影響を受けない参考値。 */
  previewValue?: number;
  previewError?: string;
  /**
   * 提案コードを実行した場合に、生成される変数（例: hello）へ実際に格納される整数値
   * （スケール済みの生の値。C言語の変数がそのまま保持する値と一致する）。桁あふれを避けるため
   * 文字列で表現する。ゼロ除算やシミュレーション不能な入力の場合は undefined になり、
   * その理由は fixedPointPreviewError に入る。
   */
  fixedPointRawValue?: string;
  /**
   * fixedPointRawValue を resultScale で実数へ換算した値（参考情報）。仕様上の計算結果
   * （previewValue）との差が、固定小数点化（スケール量子化・整数除算の切り捨て等）による誤差にあたる。
   */
  fixedPointPreviewValue?: number;
  fixedPointPreviewError?: string;
  /** ゼロ除算の可能性がある除算をif/elseで分岐したコードとして提案した場合 true。要フォールバック値の見直し。 */
  hasZeroDivisionGuard: boolean;
  /** この式が最終的に依存している末端の値要素一覧（コード提案画面でのライブ入力用）。 */
  inputs: PreviewInput[];
  /**
   * 参照している式のうち、まだ「提案」されていないもの（FR-19）。生成はブロックしないが、
   * これらの式についてもコード提案・挿入を行わないと、このコードが参照する変数が
   * 実際には存在しないままになる点に注意が必要。
   */
  unproposedReferences: string[];
  /**
   * ある関数の戻り値を別の関数の引数としてそのまま使う際、両者の単位が食い違っていたため
   * 登録済みのconvert関数を自動的に挟み込んだ場合の説明文（発生順）。
   */
  unitConversionsInserted: string[];
  /**
   * 選択の余地があった箇所（今のところ関数選定の曖昧さのみ）について、他の適合候補を使った
   * 場合の代替案。forcedChoiceを指定してgenerateCodeを呼んだ場合は生成しない（undefined）。
   */
  alternatives?: GenerateAlternative[];
  /**
   * 完全精度での計算（FR-17a）ではどの型にも収まらずオーバーフロー回避不可能だったため、
   * 乗算の一部を目的スケールへ先に縮小してから掛けることで精度を一部犠牲にして生成した場合、
   * その旨を説明する注意書き。undefinedの場合は通常どおり完全精度で生成できている。
   */
  overflowFallbackNote?: string;
}

export interface GenerateBlocked {
  status: 'blocked';
  formulaName: string;
  reason: 'not-a-formula' | 'parse-error' | 'unregistered' | 'cycle' | 'plan-error' | 'scope-violation';
  message: string;
  unregistered?: UnregisteredElement[];
  cycle?: string[];
  scopeViolations?: ScopeViolation[];
}

export type GenerateResult = GenerateSuccess | GenerateBlocked;

/** 1回の関数呼び出し箇所あたりに提示する代替案の数と、式全体で提示する代替案の総数の上限（計算量を抑えるため）。 */
const MAX_ALTERNATIVES = 4;

export interface GenerateOptions {
  /**
   * 値要素の想定値の上書き（コード提案画面でのライブ入力用）。指定した値要素については、
   * 登録済みの想定値の代わりにこの値を使ってプレビュー（previewValue・fixedPointPreviewValue）
   * を計算する。登録内容自体・生成されるコード（statement）はoverridesの影響を受けない。
   */
  overrides?: Readonly<Record<string, number>>;
  /**
   * ある1箇所の関数呼び出しについて、自動選定の代わりに指定した関数要素を強制的に使う
   * （「複数案」のうち1つを選んだ状態でのライブ入力の再計算に使う）。
   * 指定した場合、返り値の alternatives は生成しない（代替案のさらに代替案、という再帰を避けるため）。
   */
  forcedChoice?: ForcedFunctionChoice;
  /**
   * トップレベルの`+`/`-`の連鎖を、項ごとに中間変数へ分解した提案コードを生成する
   * （長い1文になりがちな提案コードを読みやすくするためのオプション。既定false）。
   * 分解してもしなくても最終的な値・型・スケールは変わらず、コードの形だけが変わる。
   */
  decompose?: boolean;
}

/**
 * 式要素のコード提案を生成する（5.2節）。未登録要素が残っている場合・循環参照がある場合は
 * 生成を保留する（FR-21, FR-09）。参照している式がまだコード提案・挿入されていない場合は、
 * 生成をブロックはせず、その場で参照先のスケール・型を推定した上で続行し、その旨を
 * `unproposedReferences` として警告的に返す（FR-19の「警告し、促す」という文言に沿った運用）。
 * ただし参照先の式自体にエラー（未登録要素・関数選定不可・オーバーフロー等）があれば、
 * それはそのままこの式の生成エラーとして伝播する。
 *
 * `options` の各項目の詳細は GenerateOptions を参照。
 */
export function generateCode(formulaName: string, model: GenerateModel, options: GenerateOptions = {}): GenerateResult {
  const { overrides = {}, forcedChoice, decompose = false } = options;
  const el = model.get(formulaName);
  if (!el || el.kind !== 'formula') {
    return { status: 'blocked', formulaName, reason: 'not-a-formula', message: `${formulaName} は式要素ではありません` };
  }
  const formula = el as FormulaElement;

  let ast: Expr;
  try {
    ast = parseExpression(formula.expression);
  } catch (e) {
    const message = e instanceof ParseError ? e.message : String(e);
    return { status: 'blocked', formulaName, reason: 'parse-error', message };
  }

  const analysis = analyzeExpr(ast, formulaName, model);
  if (analysis.unregistered.length > 0) {
    return {
      status: 'blocked',
      formulaName,
      reason: 'unregistered',
      message: `未登録の要素が残っているため生成を保留します: ${analysis.unregistered.map((u) => u.name).join(', ')}`,
      unregistered: analysis.unregistered
    };
  }

  const cycle = model.detectFormulaCycle();
  if (cycle && cycle.includes(formulaName)) {
    return {
      status: 'blocked',
      formulaName,
      reason: 'cycle',
      message: `式が循環参照しています: ${cycle.join(' -> ')}`,
      cycle
    };
  }

  // コードブロックの可視性チェック（Public要素・コンポーネント直下の要素はどこからでも参照可、
  // Private要素は同じブロックの中からのみ参照可）。
  const scopeViolations = checkScopeViolations(analysis, model, formula.blockName);
  if (scopeViolations.length > 0) {
    return {
      status: 'blocked',
      formulaName,
      reason: 'scope-violation',
      message: `参照している要素がこの式のスコープから見えない位置（別のブロックのPrivate区画）にあります: ${scopeViolations.map((v) => v.name).join(', ')}`,
      scopeViolations
    };
  }

  // 呼び出し記法（sin, sqrt等）から自動選定される関数候補も、スコープ外（見えない位置）のものは除外する。
  const functionElements = model
    .getAllElements()
    .filter((e): e is FunctionElement => e.kind === 'function' && isReferenceVisible(formula.blockName, e));
  const formulaTargetScale = Fraction.of(10n ** BigInt(Math.max(0, formula.requiredPrecision)));
  const typeNames = resolveTypeNames(model.getSettings());
  // 値要素の実数値（固定小数点シミュレーション用）: overridesにあればそれを、無ければ登録済みの想定値を使う。
  const leafRealValue = (name: string): number | undefined => {
    const referenced = model.get(name);
    if (!referenced || referenced.kind !== 'value') return undefined;
    return Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : effectiveAssumedValue(referenced);
  };

  /**
   * 1回分の計画・コード生成・プレビュー計算をまとめたもの（プライマリ案・各代替案で共通して使う）。
   * choiceがあれば、その1箇所だけ自動選定の代わりに指定の関数要素を強制的に使う。
   * allowPrecisionFallbackがtrueの場合、乗算の完全精度計算がオーバーフローする箇所で、
   * 精度を一部犠牲にしてでも回避するフォールバックを許可する（既定は完全精度のみ）。
   */
  function buildOnce(
    choice: ForcedFunctionChoice | undefined,
    allowPrecisionFallback: boolean
  ): { ok: true; result: Omit<GenerateSuccess, 'alternatives'>; ambiguities: FunctionAmbiguity[] } | { ok: false; message: string } {
    const ctx: PlanContext = {
      lookup: model,
      getGenerationState: (name) => {
        const referenced = model.get(name);
        return referenced && referenced.kind === 'formula' ? referenced.generationState : undefined;
      },
      functionElements,
      formulaTargetScale,
      formulaExprCache: new Map(),
      zeroDivisionGuards: [],
      usedNames: new Set(model.getAllElements().map((e) => e.name)),
      nextTempIndex: 1,
      planningStack: new Set([formulaName]),
      notYetProposedReferences: new Set(),
      typeNames,
      unitConversionsInserted: [],
      leafRealValue,
      nextCallSiteIndex: 0,
      functionAmbiguities: [],
      forcedFunctionChoice: choice,
      decompositionStatements: [],
      allowPrecisionFallback,
      precisionFallbackApplied: false
    };

    let planResult;
    try {
      planResult = decompose ? planFormulaDecomposed(ast, formula.preferredDataType, ctx) : planFormula(ast, formula.preferredDataType, ctx);
    } catch (e) {
      const message = e instanceof PlanError ? e.message : String(e);
      return { ok: false, message };
    }

    const { node, typeDiff } = planResult;

    // ゼロ除算の可能性がある除算は、if/elseで安全に分岐する中間変数の宣言・代入文として
    // 事前に出力する（要件には無いが、C言語のゼロ除算は未定義動作となるため安全側に倒す）。
    // この変数は宣言時に初期化できない（if/elseで後から代入する）ため、const は付与しない
    // （三項演算子を使えば1文で初期化しconst化できるが、三項演算子はプロジェクトの
    // コーディング規約上使用しない前提のため、あえてif/elseのまま・非constとしている）。
    const guardStatements = ctx.zeroDivisionGuards.map((g) => {
      const t = typeNames[g.type];
      return (
        `${t} ${g.tempName};\n` +
        `if (${g.conditionOperandCode} != 0) {\n` +
        `    ${g.tempName} = ${g.safeExprCode};\n` +
        `} else {\n` +
        `    ${g.tempName} = 0; /* TODO: ゼロ除算時の代替値を検討してください */\n` +
        `}`
      );
    });
    // 分解提案（options.decompose）で生成された、各項の中間変数の宣言・代入文。
    // ゼロ除算ガード（項の内部で発生したものも含む）は常にこれより前に出力する必要があるため、
    // ガードの後・最終文の前という順序にする（ガードのtempNameを分解後の項が参照し得るため）。
    // こちらも設定後に値が変わらないため const を付与する。
    const decompositionCodeStatements = ctx.decompositionStatements.map((d) => `const ${typeNames[d.type]} ${d.tempName} = ${d.code};`);
    // 最終的な提案先の変数も、この1文の中で代入されて以降は変わらないため const を付与する。
    // 挿入前にコード欄で編集できるため、後から書き換える前提であれば手動でconstを外せばよい。
    const finalStatement = `const ${typeNames[node.type]} ${formulaName} = ${node.code};`;
    const statement = [...guardStatements, ...decompositionCodeStatements, finalStatement].join('\n');

    let previewValue: number | undefined;
    let previewError: string | undefined;
    try {
      const evaluated = evaluateFormulaWithOverrides(formulaName, model, overrides);
      if (Number.isFinite(evaluated)) {
        previewValue = evaluated;
      } else {
        // NaN/Infinityは「値」型としては表示できてしまうが計算失敗を意味するため、明示的なエラーとして扱う
        previewError = `計算結果が数値になりません（${evaluated}）。想定値が関数の定義域外である可能性があります（例: sqrtに負の値、asin/acosに-1〜1の範囲外の値等）。`;
      }
    } catch (e) {
      previewError = e instanceof EvalError ? e.message : String(e);
    }

    // 固定小数点シミュレーション: node.value が、生成コードを実際に実行した場合に変数へ
    // 格納される生の整数値（除算の切り捨て・ゼロ除算ガードのフォールバック等を反映済み）。
    // int64_t等ではNumberの安全な範囲を超えうるため、桁落ちしないよう文字列で保持する。
    // 参考として、それをresultScaleで実数へ換算した値も別途計算する。
    let fixedPointRawValue: string | undefined;
    let fixedPointPreviewValue: number | undefined;
    let fixedPointPreviewError: string | undefined;
    if (node.value !== undefined) {
      fixedPointRawValue = node.value.toString();
      const asReal = Number(node.value) / node.scale.toNumber();
      if (Number.isFinite(asReal)) {
        fixedPointPreviewValue = asReal;
      }
    } else {
      fixedPointPreviewError = previewError ?? '固定小数点シミュレーションを計算できませんでした（ゼロ除算等の可能性があります）。';
    }

    const inputs: PreviewInput[] = [...collectLeafValueNames(formulaName, model)].map((name) => {
      const valueEl = model.get(name);
      if (!valueEl || valueEl.kind !== 'value') {
        // 理論上到達しないはず（collectLeafValueNamesは値要素のみを集める）
        return { name, range: { min: 0, max: 0 }, value: 0 };
      }
      return { name, unit: valueEl.unit, range: valueEl.range, value: effectiveAssumedValue(valueEl) };
    });

    return {
      ok: true,
      result: {
        status: 'ok',
        formulaName,
        statement,
        resultType: node.type,
        resultScale: node.scale.toString(),
        typeDiff,
        previewValue,
        fixedPointRawValue,
        fixedPointPreviewValue,
        fixedPointPreviewError,
        inputs,
        previewError,
        hasZeroDivisionGuard: ctx.zeroDivisionGuards.length > 0,
        unproposedReferences: [...ctx.notYetProposedReferences],
        unitConversionsInserted: ctx.unitConversionsInserted,
        overflowFallbackNote: ctx.precisionFallbackApplied
          ? '完全精度での計算がどの型にも収まらずオーバーフロー回避不可能だったため、乗算の一部を目的スケールへ先に縮小してから掛けることで、精度を一部犠牲にして生成しました。'
          : undefined
      },
      ambiguities: ctx.functionAmbiguities
    };
  }

  let primary = buildOnce(forcedChoice, false);
  if (!primary.ok) {
    // 完全精度での生成が失敗した場合のみ、精度を一部犠牲にするフォールバックを許可して再試行する。
    // 通常の（完全精度で成功する）生成では、このフォールバック経路は一切使われない。
    const fallback = buildOnce(forcedChoice, true);
    if (fallback.ok) {
      primary = fallback;
    } else {
      return { status: 'blocked', formulaName, reason: 'plan-error', message: primary.message };
    }
  }

  // forcedChoiceを指定して呼ばれた場合（代替案自身の再計算）は、さらにその代替案を作らない。
  if (forcedChoice) {
    return primary.result;
  }

  const alternatives: GenerateAlternative[] = [];
  outer: for (const ambiguity of primary.ambiguities) {
    for (const altName of ambiguity.alternativeNames) {
      if (alternatives.length >= MAX_ALTERNATIVES) break outer;
      const altChoice: ForcedFunctionChoice = { callSiteIndex: ambiguity.callSiteIndex, functionName: altName };
      const alt = buildOnce(altChoice, false);
      if (!alt.ok) continue; // 代替の関数要素で計画が組めない場合は、その案だけ静かに諦める
      alternatives.push({
        label: `${ambiguity.mathKind}: ${ambiguity.chosenName} の代わりに ${altName} を使用`,
        statement: alt.result.statement,
        resultType: alt.result.resultType,
        resultScale: alt.result.resultScale,
        previewValue: alt.result.previewValue,
        previewError: alt.result.previewError,
        fixedPointRawValue: alt.result.fixedPointRawValue,
        fixedPointPreviewValue: alt.result.fixedPointPreviewValue,
        fixedPointPreviewError: alt.result.fixedPointPreviewError,
        hasZeroDivisionGuard: alt.result.hasZeroDivisionGuard,
        unitConversionsInserted: alt.result.unitConversionsInserted,
        forcedChoice: altChoice
      });
    }
  }

  return { ...primary.result, alternatives: alternatives.length > 0 ? alternatives : undefined };
}
