/**
 * 浮動小数点の丸め誤差ノイズを抑えつつ、一覧・ホバー・CodeLens等の短い表示に収まる程度の
 * 桁数へ整形する（想定値・計算結果プレビューの表示で共通して使う）。
 */
export function formatPreviewNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(value.toPrecision(6)));
}
