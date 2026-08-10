import type { Expr } from '../parser/ast';
import { parseExpression } from '../parser/parser';
import type { ElementLookup } from '../parser/analyze';
import type { FormulaElement, FormulaGenerationState, FunctionElement, MathFunctionKind, Range } from '../model/types';
import { MATH_FUNCTION_ALIASES } from '../model/types';
import type { DataType } from '../model/dataTypes';
import { Fraction, lcmFraction } from './fraction';
import { isNarrower, pickMinimalType, widerOf, type IntRange } from './typeSelect';
import { estimateFunctionOutputRange, inferRealRange } from './rangeInfer';
import { selectFunction } from './functionSelect';
import { generateTempName } from './emit';
import { applyAngleAwareMathFunction } from '../eval/evaluate';

export class PlanError extends Error {}

/**
 * ゼロ除算の可能性がある除算を、if/elseで安全に分岐したコードへ持ち上げるための情報。
 * 分母が0でない場合は通常どおりの計算結果を、0の場合は代替値（既定0、要見直しのコメント付き）を
 * 中間変数へ代入する。式全体の中では、この中間変数名がそのまま参照される。
 */
export interface ZeroDivisionGuard {
  tempName: string;
  type: DataType;
  /** 分母の実際のC式（0と比較する対象） */
  conditionOperandCode: string;
  /** 分母が0でない場合に代入する、通常の計算式 */
  safeExprCode: string;
}

/**
 * 関数呼び出し（sin, sqrt等の一般名記法によるもの）1箇所につき、条件（値域・型・単位・倍率）を
 * 満たす登録済み関数要素が複数あった場合の記録。「複数案」の提示（generate.ts側）に使う。
 * callSiteIndex は式ASTを先頭から辿った際の関数呼び出しの出現順（0始まり）。同じ式に対して
 * forcedFunctionChoiceの有無に関わらず常に同じ順序で採番されるため、複数回の再計画（プライマリ案・
 * 各代替案）をまたいで同じ呼び出し箇所を安定して指し示せる。
 */
export interface FunctionAmbiguity {
  callSiteIndex: number;
  mathKind: MathFunctionKind;
  chosenName: string;
  alternativeNames: string[];
}

/**
 * トップレベルの+/-の連鎖を項ごとに中間変数へ分解する提案（planFormulaDecomposed）で、
 * 各項につき1つ生成される「宣言・代入文」の情報。generate.ts側でC文として出力する。
 */
export interface DecompositionStatement {
  tempName: string;
  type: DataType;
  /** 代入するRHSの式（すでに完成した1つのC式。この項自身のキャスト等も含む）。 */
  code: string;
}

export interface PlanNode {
  scale: Fraction;
  realRange: Range;
  type: DataType;
  code: string;
  /** 埋め込み時に括弧が不要な単項（識別子・数値リテラル・関数呼び出し・キャスト済み式）かどうか */
  isAtom: boolean;
  /** 数値リテラル/定数(PI等)ノードか。真の場合、型変更は明示キャストではなくサフィックス変更で表現する。 */
  isLiteral?: boolean;
  /** isLiteral=true の場合の整数値（キャスト時の再表示に使う） */
  literalValue?: bigint;
  /**
   * このノードが関数呼び出し（planCall）から生成された場合、実際に使用された関数要素。
   * 別の関数の引数としてこのノードが使われる際、戻り値の単位(returnUnit)と
   * 呼び出し先の引数の単位(argUnit)が食い違っていないかの自動単位変換判定に使う。
   */
  resolvedFunction?: FunctionElement;
  /**
   * `ctx.leafRealValue` が設定されている場合に、このノードが実行時に実際に保持する
   * スケール済み整数値（＝生成コードをその通りに実行した場合の値）。除算の切り捨て等、
   * 生成コードが実際に行う整数演算を模擬して計算する（想定値プレビューの固定小数点版）。
   * 計算できない場合（該当する葉の値が無い、ゼロ除算等）は undefined のままにする。
   */
  value?: bigint;
  /**
   * このノードがcastToによる型変換「のみ」で得られたものである場合、そのキャスト元
   * （＝キャスト以外の演算を経ていない、一番元のノード）。二重・三重キャスト
   * （例: `(int64_t)(int32_t)x`）を避けるため、castToが再度呼ばれた際にここまで遡って
   * 1回のキャストへまとめ直すのに使う（詳しくはcastToのコメント参照）。
   */
  preCastNode?: PlanNode;
}

export interface PlanContext {
  lookup: ElementLookup;
  getGenerationState(name: string): FormulaGenerationState | undefined;
  functionElements: readonly FunctionElement[];
  formulaTargetScale: Fraction;
  formulaExprCache: Map<string, Expr>;
  /** ゼロ除算の可能性がある除算を発見するたびに追加される（発見順）。generate.ts側でif/elseの前置文として出力する。 */
  zeroDivisionGuards: ZeroDivisionGuard[];
  /** 中間変数名の重複を避けるための、既に使用済みの識別子（登録済み要素名＋生成済み中間変数名）。 */
  usedNames: Set<string>;
  /** 次の中間変数名を探索し始めるインデックス（呼び出しごとに増加する）。 */
  nextTempIndex: number;
  /** 再帰的なスケール推定中の式名（循環参照の防御用）。model.detectFormulaCycle()で既に弾かれるはずだが念のため。 */
  planningStack: ReadonlySet<string>;
  /** まだ「提案」されていない式が参照された場合に、その式名を記録する（生成は続行するが警告として使う）。 */
  notYetProposedReferences: Set<string>;
  /** 生成コードで使うC言語の型名（既定はstdint.h名。プロジェクト設定で上書き可能。FR: 独自typedef対応） */
  typeNames: Record<DataType, string>;
  /**
   * ある関数の戻り値を別の関数の引数としてそのまま使う際、両者の単位(argUnit/returnUnit)が
   * 食い違っていたために、登録済みのconvert関数を自動的に挟み込んだ場合の説明文（発生順）。
   * generate.ts側でユーザーへの注意書きとして提示する。
   */
  unitConversionsInserted: string[];
  /**
   * 値要素の実数値（想定値、またはコード提案画面でのライブ入力による上書き値）を返す関数。
   * 設定されている場合のみ、各PlanNodeの `value`（固定小数点シミュレーション値）を計算する。
   * 未設定（undefined）の場合はシミュレーションを行わない（スケール・型の決定だけを行う既存の
   * 呼び出し元との後方互換性のため）。
   */
  leafRealValue?: (name: string) => number | undefined;
  /**
   * 次に処理する関数呼び出し箇所（一般名記法によるもの・直接名指定によるもの問わず）に振る
   * 出現順インデックス（0始まり、呼び出しごとに増加する）。「複数案」提示のため、どの呼び出し箇所の
   * 話かを複数回の再計画をまたいで安定して特定するのに使う（詳しくはFunctionAmbiguity参照）。
   */
  nextCallSiteIndex: number;
  /**
   * 指定した呼び出し箇所（callSiteIndex）でのみ、通常の自動選定(selectFunction)の代わりに
   * この名前の関数要素を強制的に使う。代替案（他の適合候補を使った場合のコード）を
   * 生成するために、generate.ts側から1箇所だけ指定して再計画する際に使う。
   */
  forcedFunctionChoice?: { callSiteIndex: number; functionName: string };
  /**
   * 一般名記法（sin, sqrt等）による関数呼び出しのうち、条件を満たす登録済み関数要素が
   * 複数あった箇所の記録（発見順）。generate.ts側で、これを元に代替案を生成する。
   */
  functionAmbiguities: FunctionAmbiguity[];
  /**
   * planFormulaDecomposedによる分解提案で生成された、各項の中間変数の宣言・代入文（項の順）。
   * generate.ts側でゼロ除算ガードの後・最終文の前に出力する。
   */
  decompositionStatements: DecompositionStatement[];
  /**
   * 乗算の完全精度の生の積（FR-17a、除算前の掛け算）が全てのデータ型の表現範囲を超える場合に、
   * 一部の精度を犠牲にしてでもオーバーフローを回避するフォールバック案の生成を許可するかどうか。
   * 既定はfalse（常に完全精度、収まらなければエラー）。generate.ts側で、完全精度での生成が
   * 失敗した場合にのみtrueで再計画し、フォールバック案として提示する。
   */
  allowPrecisionFallback: boolean;
  /**
   * allowPrecisionFallbackがtrueの場合に、実際にこのフォールバック（精度を一部犠牲にする経路）が
   * 使われたかどうか。generate.ts側で、その旨をユーザーへ注意書きとして提示するために使う。
   */
  precisionFallbackApplied: boolean;
}

function nextTempName(ctx: PlanContext): string {
  const name = generateTempName(ctx.nextTempIndex, ctx.usedNames);
  ctx.usedNames.add(name);
  ctx.nextTempIndex++;
  return name;
}

function literalSuffix(type: DataType): string {
  if (type === 'INT64') return 'LL';
  if (type === 'UINT64') return 'ULL';
  return '';
}

function wrap(node: PlanNode): string {
  return node.isAtom ? node.code : `(${node.code})`;
}

/**
 * 型が異なる場合にのみ明示キャストを付与する（FR-18b/c）。既に同じ型なら何もしない（FR-18d）。
 * 数値リテラル/定数は値が確定しているため、キャストではなく整数サフィックス(LL/ULL等)の
 * 変更だけで表現する（冗長なキャストを避け、慣用的なC言語表現にする）。
 * キャスト自体は数値を変えない（ツールが選ぶ型は常に値域に収まることを保証しているため）ので、
 * シミュレーション値(value)はそのまま引き継ぐ。
 *
 * 二重キャストの回避（ユーザー報告のレビュー阻害要因）:
 * rescale()等の内部処理は、演算の途中で一旦「その時点で十分な最小の型」へキャストしてから、
 * 呼び出し元がさらに別の目的の型へキャストし直す、という流れが起こり得る（例: 除算後にいったん
 * INT32へ絞り込み、直後にその式全体の希望データ型INT64へ再度キャストする等）。この場合、素直に
 * 実装すると `(int64_t)(int32_t)(...)` のように無意味な二重キャストがコード上に残ってしまい、
 * MISRA等のレビューで「このキャストの並びは正しいか」を余計に確認させる原因になる。
 * ツールが選ぶ型は常にその時点の値域を安全に表現できることを保証しているため、途中のキャストを
 * 経由してもしなくても実行時の値は変わらない。そこで、キャストのみで得られたノード（間に演算を
 * 挟んでいないもの）を再度キャストする際は、直前のキャストを経由せずキャスト元まで遡って
 * 1回のキャストへまとめ、`(int64_t)(...)` のような単純な形に保つ。
 */
function castTo(node: PlanNode, type: DataType, ctx: PlanContext): PlanNode {
  if (node.type === type) return node;
  if (node.isLiteral && node.literalValue !== undefined) {
    return { ...node, type, code: `${node.literalValue}${literalSuffix(type)}` };
  }
  const source = node.preCastNode ?? node;
  return {
    scale: node.scale,
    realRange: node.realRange,
    type,
    code: `(${ctx.typeNames[type]})${wrap(source)}`,
    isAtom: true,
    value: node.value,
    preCastNode: source
  };
}

function scaledIntRange(realRange: Range, scale: Fraction): IntRange {
  const s = scale.toNumber();
  return { min: BigInt(Math.floor(realRange.min * s)), max: BigInt(Math.ceil(realRange.max * s)) };
}

function pickTypeOrThrow(range: IntRange): DataType {
  const t = pickMinimalType(range);
  if (!t) {
    throw new PlanError(`値域 [${range.min}, ${range.max}] が全てのデータ型の表現範囲を超えています（オーバーフロー回避不可能）`);
  }
  return t;
}

function mulRange(a: Range, b: Range): Range {
  const c = [a.min * b.min, a.min * b.max, a.max * b.min, a.max * b.max];
  return { min: Math.min(...c), max: Math.max(...c) };
}

function divRange(a: Range, b: Range): Range {
  const c = [a.min / b.min, a.min / b.max, a.max / b.min, a.max / b.max];
  return { min: Math.min(...c), max: Math.max(...c) };
}

/**
 * ノードを目的のスケールへ変換する（FR-17a: 除算前の倍数乗算による調整の共通実装）。
 * 目的のスケールが既に一致する場合は演算を追加せず、値域に基づく最終的な型のみを確定する（FR-18e）。
 * シミュレーション値(value)は、生成コードが実際に行う「* ratio.num」「/ ratio.den（切り捨て）」と
 * 同じ演算をBigIntで再現して更新する（除算はC言語の整数除算と同じくゼロ方向への切り捨て）。
 */
function rescale(node: PlanNode, targetScale: Fraction, ctx: PlanContext): PlanNode {
  if (node.scale.equals(targetScale)) {
    // スケール変換が不要な場合は演算を追加しない。既存の型（登録済み/既に決定済みの型）を
    // 尊重し、値域から再計算した「より狭い型」へ勝手に絞り込むような余計なキャストも行わない（FR-18d, FR-18e）。
    return node;
  }

  const ratio = targetScale.div(node.scale);
  let current = node;

  if (ratio.num !== 1n) {
    const scaleAfterMul = node.scale.mul(Fraction.of(ratio.num));
    const typeAfterMul = pickTypeOrThrow(scaledIntRange(node.realRange, scaleAfterMul));
    const workingType = widerOf(current.type, typeAfterMul);
    const casted = castTo(current, workingType, ctx);
    current = {
      scale: scaleAfterMul,
      realRange: node.realRange,
      type: workingType,
      code: `${wrap(casted)} * ${ratio.num}${literalSuffix(workingType)}`,
      isAtom: false,
      value: casted.value !== undefined ? casted.value * ratio.num : undefined
    };
  }

  if (ratio.den !== 1n) {
    // 除算による縮小が実際に発生する場合のみ、値域に基づく最終的な（より狭い）型への
    // 絞り込みを許可する。乗算のみ（スケールを上げるだけ）の場合はここへ来ない＝絞り込まない（FR-18e）。
    const finalType = pickTypeOrThrow(scaledIntRange(node.realRange, targetScale));
    const workingType = widerOf(current.type, finalType);
    const casted = castTo(current, workingType, ctx);
    current = {
      scale: targetScale,
      realRange: node.realRange,
      type: workingType,
      code: `${wrap(casted)} / ${ratio.den}${literalSuffix(workingType)}`,
      isAtom: false,
      // BigIntの / はC言語の整数除算と同じくゼロ方向へ切り捨てる
      value: casted.value !== undefined ? casted.value / ratio.den : undefined
    };
    current = castTo(current, finalType, ctx);
  }

  return current;
}

function planUnary(op: '-' | '+' | '~', child: PlanNode, ctx: PlanContext): PlanNode {
  if (op === '+') return child;
  if (op === '-') {
    const realRange: Range = { min: -child.realRange.max, max: -child.realRange.min };
    // 単項演算はスケール・値域を変えるだけの操作であり、削減されるものではないため
    // オペランドより狭い型へ絞り込む理由はない（必要なら widerOf により拡大のみ行う）。FR-18e
    const type = pickTypeOrThrow(scaledIntRange(realRange, child.scale));
    const workingType = widerOf(child.type, type);
    const casted = castTo(child, workingType, ctx);
    return {
      scale: child.scale,
      realRange,
      type: workingType,
      code: `-${wrap(casted)}`,
      isAtom: false,
      value: casted.value !== undefined ? -casted.value : undefined
    };
  }
  // '~' (ビット反転): 無次元整数を前提とした簡易対応
  const realRange: Range = { min: -child.realRange.max - 1, max: -child.realRange.min - 1 };
  const type = pickTypeOrThrow(scaledIntRange(realRange, child.scale));
  const workingType = widerOf(child.type, type);
  const casted = castTo(child, workingType, ctx);
  return {
    scale: child.scale,
    realRange,
    type: workingType,
    code: `~${wrap(casted)}`,
    isAtom: false,
    value: casted.value !== undefined ? ~casted.value : undefined
  };
}

function planAddSub(op: '+' | '-', l: PlanNode, r: PlanNode, ctx: PlanContext): PlanNode {
  const common = lcmFraction(l.scale, r.scale);
  const lAdj = rescale(l, common, ctx);
  const rAdj = rescale(r, common, ctx);
  const realRange: Range =
    op === '+'
      ? { min: l.realRange.min + r.realRange.min, max: l.realRange.max + r.realRange.max }
      : { min: l.realRange.min - r.realRange.max, max: l.realRange.max - r.realRange.min };
  const resultType = pickTypeOrThrow(scaledIntRange(realRange, common));
  // 加減算はスケールを変えないため、和の値域がオペランドより狭くても「削減」ではない。
  // オペランドより狭い型への絞り込みは行わず、必要な拡大(オーバーフロー回避)のみ適用する。FR-18e
  const workingType = widerOf(widerOf(lAdj.type, rAdj.type), resultType);
  const lCast = castTo(lAdj, workingType, ctx);
  const rCast = castTo(rAdj, workingType, ctx);
  const value =
    lCast.value !== undefined && rCast.value !== undefined ? (op === '+' ? lCast.value + rCast.value : lCast.value - rCast.value) : undefined;
  return { scale: common, realRange, type: workingType, code: `${wrap(lCast)} ${op} ${wrap(rCast)}`, isAtom: false, value };
}

/** 乗算: 自然スケール(Sa*Sb)が目的スケールを超える場合のみ、超過分を除算で削り込む（FR-17a）。 */
function planMul(l: PlanNode, r: PlanNode, ctx: PlanContext): PlanNode {
  const naturalScale = l.scale.mul(r.scale);
  const realRange = mulRange(l.realRange, r.realRange);
  const targetScale = naturalScale.compare(ctx.formulaTargetScale) > 0 ? ctx.formulaTargetScale : naturalScale;

  const rawRange = scaledIntRange(realRange, naturalScale);
  const rawType = pickMinimalType(rawRange);
  if (rawType) {
    // 完全精度パス（FR-17a）: 生の積をそのまま計算してから目的スケールへ縮小する。
    const workingType = widerOf(widerOf(l.type, r.type), rawType);
    const lCast = castTo(l, workingType, ctx);
    const rCast = castTo(r, workingType, ctx);
    const rawValue = lCast.value !== undefined && rCast.value !== undefined ? lCast.value * rCast.value : undefined;
    const raw: PlanNode = {
      scale: naturalScale,
      realRange,
      type: workingType,
      code: `${wrap(lCast)} * ${wrap(rCast)}`,
      isAtom: false,
      value: rawValue
    };
    return rescale(raw, targetScale, ctx);
  }

  // 完全精度の生の積（乗算前のスケールSa*Sbのまま）はどの型にも収まらない。
  // ここで諦める前に、目的スケールでの最終結果自体は収まるかを確認する（収まらなければ
  // 要求精度自体が値域に対して細かすぎるということなので、フォールバックでも救えない）。
  if (!ctx.allowPrecisionFallback) {
    throw new PlanError(`値域 [${rawRange.min}, ${rawRange.max}] が全てのデータ型の表現範囲を超えています（オーバーフロー回避不可能）`);
  }
  const finalRange = scaledIntRange(realRange, targetScale);
  const finalType = pickMinimalType(finalRange);
  if (!finalType) {
    throw new PlanError(
      `値域 [${finalRange.min}, ${finalRange.max}] は目的スケールでも全てのデータ型の表現範囲を超えています（オーバーフロー回避不可能。要求精度を下げる必要があります）`
    );
  }
  // フォールバック: 右オペランドを先に目的スケール相当まで落としてから掛けることで、
  // 乗算の途中経過（生の積）が目的スケールの範囲に収まるようにする（AとBの積を計算してから
  // 縮小するのではなく、先にBを縮小してから掛ける）。この事前の縮小分だけ精度を犠牲にする。
  // ただし、右オペランド単独への縮小（targetScale/l.scale）がスケール1未満になる場合、
  // それは「小数点以下しか残らない」＝実質的に情報が全て失われる縮小しすぎであるため、
  // 右オペランドはスケール1（整数の桁のみ残す）に留め、残りの縮小は左オペランド側で
  // 吸収する（両者に無理なく分担させることで、どちらか一方が丸ごと0になる事態を避ける）。
  let desiredRScale = targetScale.div(l.scale);
  let lNeedsReduction = false;
  if (desiredRScale.compare(Fraction.of(1)) < 0) {
    desiredRScale = Fraction.of(1);
    lNeedsReduction = true;
  }
  const rReduced = rescale(r, desiredRScale, ctx);
  const lReduced = lNeedsReduction ? rescale(l, targetScale.div(desiredRScale), ctx) : l;
  const workingType = widerOf(widerOf(lReduced.type, rReduced.type), finalType);
  const lCast = castTo(lReduced, workingType, ctx);
  const rCast = castTo(rReduced, workingType, ctx);
  const value = lCast.value !== undefined && rCast.value !== undefined ? lCast.value * rCast.value : undefined;
  ctx.precisionFallbackApplied = true;
  return {
    scale: targetScale,
    realRange,
    type: workingType,
    code: `${wrap(lCast)} * ${wrap(rCast)}`,
    isAtom: false,
    value
  };
}

/** 除算: 精度を失わないよう、除算前に (Sb*Sout/Sa) を乗算してから割る（FR-17a）。常に式全体の目的スケールへ正規化する。 */
function planDiv(l: PlanNode, r: PlanNode, ctx: PlanContext): PlanNode {
  const realRange = divRange(l.realRange, r.realRange);
  const targetScale = ctx.formulaTargetScale;

  const adjRatio = r.scale.mul(targetScale).div(l.scale);
  const preDivScale = l.scale.mul(adjRatio);
  const lAdjusted = rescale(l, preDivScale, ctx);

  const numeratorType = pickTypeOrThrow(scaledIntRange(l.realRange, preDivScale));
  const workingType = widerOf(widerOf(lAdjusted.type, r.type), numeratorType);
  const lCast = castTo(lAdjusted, workingType, ctx);
  const rCast = castTo(r, workingType, ctx);
  // preDivScale/r.scale は構成上 targetScale に厳密に一致する
  // シミュレーション値: 分母が実際に0の場合はBigIntの除算がエラーになるため、その場合は
  // undefined にしておく（後段のゼロ除算ガード判定で、ガードのフォールバック値0に置き換える）。
  const rawValue =
    lCast.value !== undefined && rCast.value !== undefined ? (rCast.value !== 0n ? lCast.value / rCast.value : undefined) : undefined;
  const raw: PlanNode = {
    scale: targetScale,
    realRange,
    type: workingType,
    code: `${wrap(lCast)} / ${wrap(rCast)}`,
    isAtom: false,
    value: rawValue
  };
  const result = rescale(raw, targetScale, ctx);

  // 分母の値域に0が含まれうる場合、C言語のゼロ除算は未定義動作となるため、
  // 生成を保留するのではなく if/else で分岐した安全なコードを提案する。
  // 実行時に分母が0かどうかで分岐し、0の場合は代替値（既定0、要見直し）を使う。
  if (r.realRange.min <= 0 && r.realRange.max >= 0) {
    const tempName = nextTempName(ctx);
    ctx.zeroDivisionGuards.push({
      tempName,
      type: result.type,
      conditionOperandCode: wrap(rCast),
      safeExprCode: result.code
    });
    // シミュレーション上も、実際の分母の値に応じてif/elseのどちらが実行されるかを再現する。
    const guardedValue = rCast.value !== undefined ? (rCast.value === 0n ? 0n : result.value) : undefined;
    return { scale: result.scale, realRange: result.realRange, type: result.type, code: tempName, isAtom: true, value: guardedValue };
  }

  return result;
}

function planBitwiseOrMod(op: '%' | '&' | '|' | '<<' | '>>', l: PlanNode, r: PlanNode, ctx: PlanContext): PlanNode {
  let realRange: Range;
  switch (op) {
    case '%': {
      const bound = Math.max(Math.abs(r.realRange.min), Math.abs(r.realRange.max));
      realRange = { min: -bound, max: bound };
      break;
    }
    case '&':
    case '|': {
      const bound = Math.max(Math.abs(l.realRange.min), Math.abs(l.realRange.max), Math.abs(r.realRange.min), Math.abs(r.realRange.max));
      realRange = { min: -bound, max: bound };
      break;
    }
    case '<<': {
      const shift = Math.max(Math.abs(r.realRange.min), Math.abs(r.realRange.max));
      const factor = Math.pow(2, shift);
      realRange = { min: l.realRange.min * factor, max: l.realRange.max * factor };
      break;
    }
    case '>>': {
      const shift = Math.max(Math.abs(r.realRange.min), Math.abs(r.realRange.max));
      const factor = Math.pow(2, shift);
      realRange = { min: l.realRange.min / factor, max: l.realRange.max / factor };
      break;
    }
  }
  // ビット演算・剰余は無次元整数を前提とし、左辺のスケールをそのまま維持する簡易対応
  const scale = l.scale;
  const resultType = pickTypeOrThrow(scaledIntRange(realRange, scale));
  const workingType = widerOf(widerOf(l.type, r.type), resultType);
  const lCast = castTo(l, workingType, ctx);
  const rCast = castTo(r, workingType, ctx);
  let value: bigint | undefined;
  if (lCast.value !== undefined && rCast.value !== undefined) {
    try {
      switch (op) {
        case '%':
          value = rCast.value !== 0n ? lCast.value % rCast.value : undefined;
          break;
        case '&':
          value = lCast.value & rCast.value;
          break;
        case '|':
          value = lCast.value | rCast.value;
          break;
        case '<<':
          value = rCast.value >= 0n ? lCast.value << rCast.value : undefined;
          break;
        case '>>':
          value = rCast.value >= 0n ? lCast.value >> rCast.value : undefined;
          break;
      }
    } catch {
      // 想定外に大きなシフト量等でBigIntが例外を投げた場合も、シミュレーションだけを諦める
      // （コード生成自体は影響を受けない）。
      value = undefined;
    }
  }
  return { scale, realRange, type: workingType, code: `${wrap(lCast)} ${op} ${wrap(rCast)}`, isAtom: false, value };
}

/** 関数要素をノードへ適用する（スケール調整・キャスト・呼び出しコードの構成をまとめた共通処理）。 */
function applyFunctionToNode(fn: FunctionElement, node: PlanNode, ctx: PlanContext): PlanNode {
  const requiredScale = Fraction.fromReal(fn.argScale);
  const rescaledArg = rescale(node, requiredScale, ctx);
  const castArg = castTo(rescaledArg, fn.argType, ctx);
  const outputRealRange = estimateFunctionOutputRange(fn.mathFunction, node.realRange, fn.conversionFactor, fn.angleUnit);

  // シミュレーション値: 関数自体（sin/sqrt等のテーブル実装、あるいは単位変換）は整数演算だけでは
  // 再現できないため、実数へ戻して数学関数を適用し、戻り値のスケールで再度量子化する
  // （四捨五入。実際のハードウェア実装が入力をどう整数へ格納したかに最も近い近似）。
  // 三角関数でangleUnitが'degree'の場合は、内部でラジアンとの変換を行った上で適用する。
  let value: bigint | undefined;
  if (castArg.value !== undefined) {
    const argScaleNumber = requiredScale.toNumber();
    const realArg = Number(castArg.value) / argScaleNumber;
    const realResult =
      fn.mathFunction === 'convert' ? realArg * (fn.conversionFactor ?? 1) : applyAngleAwareMathFunction(fn.mathFunction, realArg, fn.angleUnit);
    if (Number.isFinite(realResult)) {
      value = BigInt(Math.round(realResult * fn.returnScale));
    }
  }

  return {
    scale: Fraction.fromReal(fn.returnScale),
    realRange: outputRealRange,
    type: fn.returnType,
    code: `${fn.name}(${wrap(castArg)})`,
    isAtom: true,
    resolvedFunction: fn,
    value
  };
}

/**
 * ある関数の引数が、別の関数の呼び出し結果をそのまま使っている場合、その引数を要求する単位と
 * 参照元の関数の戻り値の単位が食い違っていないかを確認する。食い違っており、かつ両者を橋渡しする
 * 登録済みのconvert関数（argUnit/returnUnitが一致するもの）が見つかれば、それを自動的に挟み込む
 * （例: atan(x)がdegreeを返し、sinがradianの引数を要求する場合、convert関数を自動的に挿入する）。
 * 適合するconvert関数が見つからない場合は何もしない（エラーにはせず、既存の型不一致と同様に
 * そのまま計画を続行する。関数選定自体は単位を判定基準にしていないため）。
 */
function maybeBridgeUnitMismatch(argNode: PlanNode, outerFn: FunctionElement, ctx: PlanContext): PlanNode {
  const innerFn = argNode.resolvedFunction;
  if (!innerFn || !innerFn.returnUnit || !outerFn.argUnit) return argNode;
  if (innerFn.returnUnit === outerFn.argUnit) return argNode;

  const convertFn = ctx.functionElements.find(
    (f) => f.mathFunction === 'convert' && f.argUnit === innerFn.returnUnit && f.returnUnit === outerFn.argUnit
  );
  if (!convertFn) return argNode;

  ctx.unitConversionsInserted.push(
    `${innerFn.name}の戻り値（単位: ${innerFn.returnUnit}）を、${outerFn.name}の引数（単位: ${outerFn.argUnit}）に合わせて ${convertFn.name} で自動的に単位変換しました。`
  );
  return applyFunctionToNode(convertFn, argNode, ctx);
}

function planCall(expr: Expr & { type: 'call' }, ctx: PlanContext): PlanNode {
  if (expr.args.length !== 1) {
    throw new PlanError(`関数 ${expr.name} は引数を1つ取る想定です`);
  }
  // 呼び出し箇所の出現順インデックスを採番する（直接名指定・一般名記法いずれも対象。
  // forcedFunctionChoiceの有無に関わらず常に同じ順序で増えるため、複数回の再計画をまたいで
  // 同じ呼び出し箇所を安定して指し示せる）。
  const callSiteIndex = ctx.nextCallSiteIndex++;
  const argNode = planNode(expr.args[0], ctx);
  const argRealRange = inferRealRange(expr.args[0], ctx.lookup, ctx.formulaExprCache);

  // 呼び出し名が登録済み「関数」要素名と直接一致する場合は、その要素をそのまま使う（選定不要）
  const direct = ctx.lookup.get(expr.name);
  let fn: FunctionElement;
  if (direct && direct.kind === 'function') {
    fn = direct;
  } else {
    const mathKind = MATH_FUNCTION_ALIASES[expr.name];
    if (!mathKind) {
      throw new PlanError(`未対応の関数呼び出しです: ${expr.name}`);
    }
    if (ctx.forcedFunctionChoice && ctx.forcedFunctionChoice.callSiteIndex === callSiteIndex) {
      // 代替案の再計画: この呼び出し箇所だけ、自動選定を経ずに指定された関数要素を強制的に使う。
      const forced = ctx.functionElements.find((f) => f.name === ctx.forcedFunctionChoice?.functionName);
      if (!forced) {
        throw new PlanError(`代替案の生成に失敗しました: 関数要素 '${ctx.forcedFunctionChoice.functionName}' が見つかりません`);
      }
      fn = forced;
    } else {
      const selection = selectFunction(mathKind, argRealRange, argNode.scale, ctx.functionElements);
      if (!selection) {
        throw new PlanError(
          `関数 '${expr.name}'（${mathKind}）について、値域・型・単位・倍率が適合する登録済み関数要素が見つかりません（FR-16）`
        );
      }
      fn = selection.element;
      if (selection.alternatives.length > 0) {
        ctx.functionAmbiguities.push({
          callSiteIndex,
          mathKind,
          chosenName: fn.name,
          alternativeNames: selection.alternatives.map((a) => a.name)
        });
      }
    }
  }

  // 引数が別の関数呼び出しの結果であり、その戻り値の単位がこの関数の引数の単位と食い違う場合、
  // 登録済みのconvert関数を自動的に挟み込む（関数の戻り値を別の関数の引数として使う場合のみ対象）。
  const bridgedArg = maybeBridgeUnitMismatch(argNode, fn, ctx);

  return applyFunctionToNode(fn, bridgedArg, ctx);
}

/**
 * 式要素（参照先）を、その式自身の目的スケールへ計画する。参照元の式からは、この結果の
 * scale/type/valueだけを使う（コード自体は生成しない。要素名をそのまま変数として読み込む想定。FR-19）。
 * 既に「提案・挿入」済み（generationStateあり）の場合は、そのスケール・型を信頼する
 * （実際に生成済みのコードと食い違わないようにするため）。未提案の場合は要求精度から
 * その場で推定する。value（固定小数点シミュレーション値）は、いずれの場合も参照先の式を
 * 実際にもう一段計画してその場で計算する（参照先のコード自体は再生成しないが、値の計算だけは行う）。
 */
function planReferencedFormula(formulaEl: FormulaElement, ctx: PlanContext): { scale: Fraction; type: DataType; value?: bigint } {
  if (ctx.planningStack.has(formulaEl.name)) {
    throw new PlanError(`式が循環参照しています: ${[...ctx.planningStack, formulaEl.name].join(' -> ')}`);
  }

  let ast: Expr;
  try {
    ast = parseExpression(formulaEl.expression);
  } catch (e) {
    throw new PlanError(`参照している式 '${formulaEl.name}' の計算式に構文エラーがあります: ${e instanceof Error ? e.message : String(e)}`);
  }

  const state = ctx.getGenerationState(formulaEl.name);
  const targetScale = state
    ? Fraction.parse(state.resultScale)
    : Fraction.of(10n ** BigInt(Math.max(0, formulaEl.requiredPrecision)));

  const childCtx: PlanContext = {
    lookup: ctx.lookup,
    getGenerationState: ctx.getGenerationState,
    functionElements: ctx.functionElements,
    formulaTargetScale: targetScale,
    formulaExprCache: ctx.formulaExprCache,
    // この場では参照先の式の実際のコードは生成しない（スケール・型・値だけを知りたい）ため、
    // ゼロ除算ガード・中間変数名は使い捨てにする（親の生成結果には影響させない）。
    zeroDivisionGuards: [],
    usedNames: new Set(ctx.usedNames),
    nextTempIndex: 1,
    planningStack: new Set([...ctx.planningStack, formulaEl.name]),
    // 孫参照（さらにその先の未提案の式）の警告も、同じ集合にまとめて伝播させる
    notYetProposedReferences: ctx.notYetProposedReferences,
    typeNames: ctx.typeNames,
    unitConversionsInserted: [],
    leafRealValue: ctx.leafRealValue,
    // 参照先の式は別のASTを持つ独立した計画（コード自体は生成しない）のため、呼び出し箇所の
    // 採番も強制選択も親から引き継がず、この場限りのものとして扱う（forcedFunctionChoiceは
    // 親の式のcallSiteIndexを指すものであり、ここでは意味を持たないため設定しない）。
    nextCallSiteIndex: 0,
    functionAmbiguities: [],
    decompositionStatements: [],
    // 参照先の式のスケール・型推定はこの場限りの見積もりであり、フォールバックの適用有無を
    // 呼び出し元へ伝える手段も無いため、ここでは常に無効（完全精度のみ）にしておく。
    allowPrecisionFallback: false,
    precisionFallbackApplied: false
  };

  const rootNatural = planNode(ast, childCtx);
  const rootAtTarget = rescale(rootNatural, targetScale, childCtx);

  let finalType: DataType;
  if (state) {
    // 既に生成・挿入済みのコードが実際に使っている型をそのまま信頼する
    finalType = state.resultType;
  } else {
    const minimalType = rootAtTarget.type;
    finalType = isNarrower(formulaEl.preferredDataType, minimalType) ? minimalType : formulaEl.preferredDataType;
  }
  const finalNode = castTo(rootAtTarget, finalType, childCtx);
  return { scale: targetScale, type: finalType, value: finalNode.value };
}

export function planNode(expr: Expr, ctx: PlanContext): PlanNode {
  switch (expr.type) {
    case 'num':
    case 'const': {
      // 数値リテラル・定数(PI等)は「実数値 = 整数値 / スケール」の関係になるよう、
      // スケールを分数の分母(den)、整数値を分子(num)として表現する
      // （frac自体(num/den)は実数値そのものにすぎず、スケールではない点に注意）。
      // リテラルは常に厳密な整数値が確定しているため、シミュレーション値もそのまま使える。
      const value = expr.type === 'const' ? Math.PI : expr.value;
      const frac = Fraction.fromReal(value);
      const scale = Fraction.of(frac.den);
      const type = pickTypeOrThrow({ min: frac.num, max: frac.num });
      return {
        scale,
        realRange: { min: value, max: value },
        type,
        code: `${frac.num}${literalSuffix(type)}`,
        isAtom: true,
        isLiteral: true,
        literalValue: frac.num,
        value: frac.num
      };
    }
    case 'ident': {
      const el = ctx.lookup.get(expr.name);
      if (!el) throw new PlanError(`未登録の識別子です: ${expr.name}`);
      if (el.kind === 'value') {
        const scale = Fraction.fromReal(el.scale);
        const realValue = ctx.leafRealValue?.(expr.name);
        const value = realValue !== undefined ? BigInt(Math.round(realValue * el.scale)) : undefined;
        return { scale, realRange: { ...el.range }, type: el.dataType, code: expr.name, isAtom: true, value };
      }
      if (el.kind === 'formula') {
        const realRange = inferRealRange(expr, ctx.lookup, ctx.formulaExprCache);
        const state = ctx.getGenerationState(el.name);
        if (!state) {
          // まだ提案されていない場合でも生成をブロックせず、その場でスケール・型を推定する。
          // ただし参照先の式自体にエラーがあれば、それはそのまま参照元のエラーとして伝播する。
          ctx.notYetProposedReferences.add(el.name);
        }
        const { scale, type, value } = planReferencedFormula(el, ctx);
        return { scale, realRange, type, code: expr.name, isAtom: true, value };
      }
      throw new PlanError(`'${expr.name}' は関数要素のため値として参照できません`);
    }
    case 'unary':
      return planUnary(expr.op, planNode(expr.expr, ctx), ctx);
    case 'binary': {
      const l = planNode(expr.left, ctx);
      const r = planNode(expr.right, ctx);
      switch (expr.op) {
        case '+':
        case '-':
          return planAddSub(expr.op, l, r, ctx);
        case '*':
          return planMul(l, r, ctx);
        case '/':
          return planDiv(l, r, ctx);
        default:
          return planBitwiseOrMod(expr.op, l, r, ctx);
      }
    }
    case 'call':
      return planCall(expr, ctx);
  }
}

export interface PlanFormulaResult {
  node: PlanNode;
  typeDiff?: { preferred: DataType; actual: DataType };
}

/**
 * 計画済みのルートノード（rootNatural）を、目的スケールへ正規化し、希望データ型で収まらなければ
 * 拡大する（FR-17, FR-18a）。planFormula・planFormulaDecomposedの共通の仕上げ処理。
 */
function finalizeFormula(rootNatural: PlanNode, preferredDataType: DataType, ctx: PlanContext): PlanFormulaResult {
  const rootAtTargetScale = rescale(rootNatural, ctx.formulaTargetScale, ctx);

  const minimalType = rootAtTargetScale.type;
  let typeDiff: PlanFormulaResult['typeDiff'];
  let finalType = preferredDataType;
  if (isNarrower(preferredDataType, minimalType)) {
    finalType = minimalType;
    typeDiff = { preferred: preferredDataType, actual: minimalType };
  }
  const finalNode = castTo(rootAtTargetScale, finalType, ctx);
  return { node: finalNode, typeDiff };
}

/** 式要素のルートを計画する。目的スケールへ正規化し、希望データ型で収まらなければ拡大する（FR-17, FR-18a）。 */
export function planFormula(formulaExpr: Expr, preferredDataType: DataType, ctx: PlanContext): PlanFormulaResult {
  const rootNatural = planNode(formulaExpr, ctx);
  return finalizeFormula(rootNatural, preferredDataType, ctx);
}

/**
 * 式のトップレベルが `+`/`-` の連鎖である場合、その各項（左結合の構文木を左から辿った際の
 * 末端）を、符号（最初の項は常に'+'）とあわせて列挙する。連鎖でない場合は、式全体を
 * 1項として返す（呼び出し側で「分解の余地なし」と判定できるよう、長さ1の配列になる）。
 * 例: `a - b + c` は `(a - b) + c` と構文解析されるため、[{a,'+'},{b,'-'},{c,'+'}] を返す。
 */
function flattenAddSubChain(expr: Expr): { expr: Expr; sign: '+' | '-' }[] {
  if (expr.type === 'binary' && (expr.op === '+' || expr.op === '-')) {
    return [...flattenAddSubChain(expr.left), { expr: expr.right, sign: expr.op }];
  }
  return [{ expr, sign: '+' }];
}

/**
 * 式のトップレベルの`+`/`-`の連鎖を、項ごとに中間変数へ分解して計画する（長い1文になりがちな
 * 提案コードを読みやすくするためのオプション機能）。各項を独立にplanNodeで計画し、その結果を
 * `ctx.decompositionStatements`へ1つずつ追加した上で、中間変数名を指す「原子」ノードへ置き換え、
 * 通常通りplanAddSubで結合する。結合のスケール調整・型拡大ロジック自体は分解の有無で変わらないため、
 * 最終的な値・型・スケールは分解してもしなくても同じになる（コードの形だけが変わる）。
 * トップレベルが`+`/`-`の連鎖でない場合（項が1つしかない場合）は、分解の余地がないため
 * 通常のplanFormulaと同じ結果を返す。
 */
export function planFormulaDecomposed(formulaExpr: Expr, preferredDataType: DataType, ctx: PlanContext): PlanFormulaResult {
  const terms = flattenAddSubChain(formulaExpr);
  if (terms.length < 2) {
    return planFormula(formulaExpr, preferredDataType, ctx);
  }

  let combined: PlanNode | undefined;
  for (const term of terms) {
    const termNode = planNode(term.expr, ctx);
    const tempName = nextTempName(ctx);
    ctx.decompositionStatements.push({ tempName, type: termNode.type, code: termNode.code });
    // 中間変数はすでにtermNodeの型そのものなので、参照する側から見ればキャスト不要な原子になる。
    // preCastNodeは明示的にクリアする（設定されたままだと、castToの二重キャスト解消ロジックが
    // 中間変数を経由せず元の式まで遡ってしまい、せっかく分解した中間変数を使わないコードに
    // 化けてしまうため）。
    const atom: PlanNode = { ...termNode, code: tempName, isAtom: true, preCastNode: undefined };
    combined = combined === undefined ? atom : planAddSub(term.sign, combined, atom, ctx);
  }

  // terms.length >= 2 を保証しているため、combined は必ず代入されている
  return finalizeFormula(combined as PlanNode, preferredDataType, ctx);
}
