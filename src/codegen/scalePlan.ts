import type { Expr } from '../parser/ast';
import { parseExpression } from '../parser/parser';
import type { ElementLookup } from '../parser/analyze';
import type { FormulaElement, FormulaGenerationState, FunctionElement, Range } from '../model/types';
import { MATH_FUNCTION_ALIASES } from '../model/types';
import type { DataType } from '../model/dataTypes';
import { Fraction, lcmFraction } from './fraction';
import { isNarrower, pickMinimalType, widerOf, type IntRange } from './typeSelect';
import { estimateFunctionOutputRange, inferRealRange } from './rangeInfer';
import { selectFunction } from './functionSelect';
import { generateTempName } from './emit';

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
 */
function castTo(node: PlanNode, type: DataType, ctx: PlanContext): PlanNode {
  if (node.type === type) return node;
  if (node.isLiteral && node.literalValue !== undefined) {
    return { ...node, type, code: `${node.literalValue}${literalSuffix(type)}` };
  }
  return { scale: node.scale, realRange: node.realRange, type, code: `(${ctx.typeNames[type]})${wrap(node)}`, isAtom: true };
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
      isAtom: false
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
      isAtom: false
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
    return { scale: child.scale, realRange, type: workingType, code: `-${wrap(casted)}`, isAtom: false };
  }
  // '~' (ビット反転): 無次元整数を前提とした簡易対応
  const realRange: Range = { min: -child.realRange.max - 1, max: -child.realRange.min - 1 };
  const type = pickTypeOrThrow(scaledIntRange(realRange, child.scale));
  const workingType = widerOf(child.type, type);
  const casted = castTo(child, workingType, ctx);
  return { scale: child.scale, realRange, type: workingType, code: `~${wrap(casted)}`, isAtom: false };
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
  return { scale: common, realRange, type: workingType, code: `${wrap(lCast)} ${op} ${wrap(rCast)}`, isAtom: false };
}

/** 乗算: 自然スケール(Sa*Sb)が目的スケールを超える場合のみ、超過分を除算で削り込む（FR-17a）。 */
function planMul(l: PlanNode, r: PlanNode, ctx: PlanContext): PlanNode {
  const naturalScale = l.scale.mul(r.scale);
  const realRange = mulRange(l.realRange, r.realRange);
  const targetScale = naturalScale.compare(ctx.formulaTargetScale) > 0 ? ctx.formulaTargetScale : naturalScale;

  const rawType = pickTypeOrThrow(scaledIntRange(realRange, naturalScale));
  const workingType = widerOf(widerOf(l.type, r.type), rawType);
  const lCast = castTo(l, workingType, ctx);
  const rCast = castTo(r, workingType, ctx);
  const raw: PlanNode = { scale: naturalScale, realRange, type: workingType, code: `${wrap(lCast)} * ${wrap(rCast)}`, isAtom: false };
  return rescale(raw, targetScale, ctx);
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
  const raw: PlanNode = { scale: targetScale, realRange, type: workingType, code: `${wrap(lCast)} / ${wrap(rCast)}`, isAtom: false };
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
    return { scale: result.scale, realRange: result.realRange, type: result.type, code: tempName, isAtom: true };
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
  return { scale, realRange, type: workingType, code: `${wrap(lCast)} ${op} ${wrap(rCast)}`, isAtom: false };
}

function planCall(expr: Expr & { type: 'call' }, ctx: PlanContext): PlanNode {
  if (expr.args.length !== 1) {
    throw new PlanError(`関数 ${expr.name} は引数を1つ取る想定です`);
  }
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
    const selection = selectFunction(mathKind, argRealRange, argNode.scale, ctx.functionElements);
    if (!selection) {
      throw new PlanError(
        `関数 '${expr.name}'（${mathKind}）について、値域・型・単位・倍率が適合する登録済み関数要素が見つかりません（FR-16）`
      );
    }
    fn = selection.element;
  }
  const requiredScale = Fraction.fromReal(fn.argScale);
  const rescaledArg = rescale(argNode, requiredScale, ctx);
  const castArg = castTo(rescaledArg, fn.argType, ctx);
  const outputRealRange = estimateFunctionOutputRange(fn.mathFunction, argRealRange, fn.conversionFactor);

  return {
    scale: Fraction.fromReal(fn.returnScale),
    realRange: outputRealRange,
    type: fn.returnType,
    code: `${fn.name}(${wrap(castArg)})`,
    isAtom: true
  };
}

/**
 * まだ「提案」されていない式要素が参照された場合に、その場でスケール・型だけを推定する
 * （FR-19: 参照先の式のコードは生成しない。要素名をそのまま変数として使うだけなので、
 * 実際に必要なのはその変数が最終的にどのスケール・型を持つことになるかだけである）。
 * 参照先の式自体に問題（未登録要素・関数選定不可・オーバーフロー等）があれば、通常どおり
 * PlanError が送出され、それは参照元の式の生成エラーとしてそのまま伝播する。
 */
function planReferencedFormulaScale(formulaEl: FormulaElement, ctx: PlanContext): { scale: Fraction; type: DataType } {
  if (ctx.planningStack.has(formulaEl.name)) {
    throw new PlanError(`式が循環参照しています: ${[...ctx.planningStack, formulaEl.name].join(' -> ')}`);
  }

  let ast: Expr;
  try {
    ast = parseExpression(formulaEl.expression);
  } catch (e) {
    throw new PlanError(`参照している式 '${formulaEl.name}' の計算式に構文エラーがあります: ${e instanceof Error ? e.message : String(e)}`);
  }

  const childCtx: PlanContext = {
    lookup: ctx.lookup,
    getGenerationState: ctx.getGenerationState,
    functionElements: ctx.functionElements,
    formulaTargetScale: Fraction.of(10n ** BigInt(Math.max(0, formulaEl.requiredPrecision))),
    formulaExprCache: ctx.formulaExprCache,
    // この場では参照先の式の実際のコードは生成しない（スケール・型だけを知りたい）ため、
    // ゼロ除算ガード・中間変数名は使い捨てにする（親の生成結果には影響させない）。
    zeroDivisionGuards: [],
    usedNames: new Set(ctx.usedNames),
    nextTempIndex: 1,
    planningStack: new Set([...ctx.planningStack, formulaEl.name]),
    // 孫参照（さらにその先の未提案の式）の警告も、同じ集合にまとめて伝播させる
    notYetProposedReferences: ctx.notYetProposedReferences,
    typeNames: ctx.typeNames
  };

  const rootNatural = planNode(ast, childCtx);
  const rootAtTarget = rescale(rootNatural, childCtx.formulaTargetScale, childCtx);
  const minimalType = rootAtTarget.type;
  const finalType = isNarrower(formulaEl.preferredDataType, minimalType) ? minimalType : formulaEl.preferredDataType;
  return { scale: childCtx.formulaTargetScale, type: finalType };
}

export function planNode(expr: Expr, ctx: PlanContext): PlanNode {
  switch (expr.type) {
    case 'num':
    case 'const': {
      // 数値リテラル・定数(PI等)は「実数値 = 整数値 / スケール」の関係になるよう、
      // スケールを分数の分母(den)、整数値を分子(num)として表現する
      // （frac自体(num/den)は実数値そのものにすぎず、スケールではない点に注意）。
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
        literalValue: frac.num
      };
    }
    case 'ident': {
      const el = ctx.lookup.get(expr.name);
      if (!el) throw new PlanError(`未登録の識別子です: ${expr.name}`);
      if (el.kind === 'value') {
        const scale = Fraction.fromReal(el.scale);
        return { scale, realRange: { ...el.range }, type: el.dataType, code: expr.name, isAtom: true };
      }
      if (el.kind === 'formula') {
        const realRange = inferRealRange(expr, ctx.lookup, ctx.formulaExprCache);
        const state = ctx.getGenerationState(el.name);
        if (state) {
          // 既に提案・挿入済みなら、実際のコードと食い違わないようそのスケール・型を信頼する
          return { scale: Fraction.parse(state.resultScale), realRange, type: state.resultType, code: expr.name, isAtom: true };
        }
        // まだ提案されていない場合でも生成をブロックせず、その場でスケール・型を推定する。
        // ただし参照先の式自体にエラーがあれば、それはそのまま参照元のエラーとして伝播する。
        ctx.notYetProposedReferences.add(el.name);
        const { scale, type } = planReferencedFormulaScale(el, ctx);
        return { scale, realRange, type, code: expr.name, isAtom: true };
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

/** 式要素のルートを計画する。目的スケールへ正規化し、希望データ型で収まらなければ拡大する（FR-17, FR-18a）。 */
export function planFormula(formulaExpr: Expr, preferredDataType: DataType, ctx: PlanContext): PlanFormulaResult {
  const rootNatural = planNode(formulaExpr, ctx);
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
