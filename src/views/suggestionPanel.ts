import * as vscode from 'vscode';
import type { ProjectModel } from '../model/projectModel';
import { generateCode, type GenerateSuccess } from '../codegen/generate';
import type { ElementsTreeProvider } from './elementsTreeProvider';

function nonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderPreviewHtml(
  previewValue: number | undefined,
  previewError: string | undefined,
  fixedPointRawValue: string | undefined,
  fixedPointPreviewValue: number | undefined,
  fixedPointPreviewError: string | undefined
): string {
  const specLine =
    previewValue !== undefined
      ? `仕様上の計算結果（実数）: <code>${previewValue}</code>`
      : `<span class="warn">仕様上の計算結果を取得できませんでした: ${esc(previewError ?? '')}</span>`;
  const fixedPointLine =
    fixedPointRawValue !== undefined
      ? `実行結果シミュレーション（変数に実際に格納される値）: <code>${fixedPointRawValue}</code>` +
        (fixedPointPreviewValue !== undefined ? ` <span class="info">（実数換算: ${fixedPointPreviewValue}）</span>` : '')
      : `<span class="warn">実行結果シミュレーションを取得できませんでした: ${esc(fixedPointPreviewError ?? '')}</span>`;
  return `<div>${specLine}</div><div>${fixedPointLine}</div>`;
}

function renderHtml(webview: vscode.Webview, expression: string, result: GenerateSuccess): string {
  const csp = webview.cspSource;
  const n = nonce();
  const typeDiff = result.typeDiff
    ? `<p class="warn">希望データ型 ${result.typeDiff.preferred} ではオーバーフローを回避できないため、${result.typeDiff.actual} へ拡大しました（FR-18a）。</p>`
    : '';
  const zeroDivisionNote = result.hasZeroDivisionGuard
    ? '<p class="warn">分母の値域に0が含まれる可能性があるため、if/elseでゼロ除算を回避するコードを提案しています。else側の代替値（既定0）はコード中のTODOコメントを確認し、必要に応じて見直してください。</p>'
    : '';
  const unproposedNote =
    result.unproposedReferences.length > 0
      ? `<p class="warn">参照している式のうち、まだ提案されていないものがあります: <code>${result.unproposedReferences.map(esc).join(', ')}</code>。` +
        'スケール・型はその場で推定していますが、このコードが参照する変数として実際にコード上に存在させるには、それらの式についても別途「コードを提案」・挿入する必要があります（FR-19）。</p>'
      : '';
  const unitConversionNote =
    result.unitConversionsInserted.length > 0
      ? `<p class="info">単位変換を自動的に挿入しました:</p><ul>${result.unitConversionsInserted.map((n2) => `<li>${esc(n2)}</li>`).join('')}</ul>`
      : '';

  const inputRows = result.inputs
    .map((input) => {
      const label = input.unit ? `${input.name}[${input.unit}]` : input.name;
      return `<div class="inputRow">
        <label for="in-${esc(input.name)}">${esc(label)}</label>
        <input type="number" step="any" id="in-${esc(input.name)}" data-name="${esc(input.name)}" value="${input.value}" />
        <span class="rangeHint">値域: ${input.range.min} 〜 ${input.range.max}</span>
      </div>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${n}';">
<style>
  body { font-family: var(--vscode-font-family); padding: 12px 16px; color: var(--vscode-foreground); }
  textarea {
    width: 100%; box-sizing: border-box; min-height: 160px; font-family: var(--vscode-editor-font-family);
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); padding: 6px;
  }
  code { background: var(--vscode-textCodeBlock-background); padding: 2px 4px; }
  .warn { color: var(--vscode-editorWarning-foreground); }
  .info { color: var(--vscode-descriptionForeground); margin-bottom: 2px; }
  #titleRow { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  #titleRow h2 { margin: 0; }
  #reload {
    background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground);
    border: none; border-radius: 2px; cursor: pointer; padding: 4px 10px; display: flex; align-items: center; gap: 4px;
  }
  #reload:disabled { opacity: 0.6; cursor: default; }
  #expressionBox {
    background: var(--vscode-textCodeBlock-background); padding: 6px 8px; border-radius: 3px;
    font-family: var(--vscode-editor-font-family); white-space: pre-wrap; word-break: break-all;
  }
  #actions { margin-top: 14px; display: flex; gap: 8px; }
  button {
    padding: 6px 14px; border: none; border-radius: 2px; cursor: pointer;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
  }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  ul { margin: 4px 0; padding-left: 20px; }
  fieldset { border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin-top: 10px; }
  legend { padding: 0 6px; opacity: 0.85; }
  .inputRow { display: flex; align-items: center; gap: 8px; margin: 4px 0; }
  .inputRow label { min-width: 120px; }
  .inputRow input { width: 110px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); padding: 2px 4px; }
  .rangeHint { opacity: 0.65; font-size: 12px; }
  #previewArea { margin-top: 8px; }
  #reloadStatus { font-size: 12px; opacity: 0.75; margin-top: 4px; }
</style>
</head>
<body>
  <div id="titleRow">
    <h2>コード提案: ${esc(result.formulaName)}</h2>
    <button id="reload" title="登録内容の最新の状態で、提案コードを再生成します（下のコード欄の手動編集は破棄されます）">↻ 再読み込み</button>
  </div>
  <div id="reloadStatus"></div>
  <label>使用式</label>
  <div id="expressionBox">${esc(expression)}</div>
  <p>スケール: <code>${esc(result.resultScale)}</code> ／ 型: <code>${result.resultType}</code></p>
  ${typeDiff}
  ${zeroDivisionNote}
  ${unproposedNote}
  ${unitConversionNote}

  <fieldset>
    <legend>パラメータを入力して計算結果を確認（登録内容は変更されません）</legend>
    ${inputRows || '<p>この式は他の値要素を参照していません。</p>'}
    <div id="previewActions"><button id="recompute">再計算</button></div>
    <div id="previewArea">${renderPreviewHtml(result.previewValue, result.previewError, result.fixedPointRawValue, result.fixedPointPreviewValue, result.fixedPointPreviewError)}</div>
  </fieldset>

  <label>提案されたコード（挿入前に編集できます）</label>
  <textarea id="code">${esc(result.statement)}</textarea>

  <div id="actions">
    <button id="insert">エディタのカーソル位置に挿入</button>
    <button id="reject" class="secondary">却下</button>
  </div>

<script nonce="${n}">
  const vscode = acquireVsCodeApi();

  document.getElementById('insert').addEventListener('click', () => {
    vscode.postMessage({ type: 'insert', code: document.getElementById('code').value });
  });
  document.getElementById('reject').addEventListener('click', () => {
    vscode.postMessage({ type: 'reject' });
  });

  const reloadButton = document.getElementById('reload');
  reloadButton.addEventListener('click', () => {
    reloadButton.disabled = true;
    document.getElementById('reloadStatus').textContent = '再読み込み中...';
    vscode.postMessage({ type: 'reload' });
  });

  const recomputeButton = document.getElementById('recompute');
  if (recomputeButton) {
    recomputeButton.addEventListener('click', () => {
      const values = {};
      document.querySelectorAll('.inputRow input').forEach((el) => {
        const name = el.getAttribute('data-name');
        const v = Number(el.value);
        if (name && !Number.isNaN(v)) values[name] = v;
      });
      vscode.postMessage({ type: 'recompute', values });
    });
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'previewUpdate') {
      const area = document.getElementById('previewArea');
      const specLine =
        msg.previewValue !== undefined
          ? '仕様上の計算結果（実数）: <code>' + msg.previewValue + '</code>'
          : '<span class="warn">仕様上の計算結果を取得できませんでした: ' + escHtml(msg.previewError || '') + '</span>';
      const fixedPointLine =
        msg.fixedPointRawValue !== undefined
          ? '実行結果シミュレーション（変数に実際に格納される値）: <code>' + msg.fixedPointRawValue + '</code>' +
            (msg.fixedPointPreviewValue !== undefined ? ' <span class="info">（実数換算: ' + msg.fixedPointPreviewValue + '）</span>' : '')
          : '<span class="warn">実行結果シミュレーションを取得できませんでした: ' + escHtml(msg.fixedPointPreviewError || '') + '</span>';
      area.innerHTML = '<div>' + specLine + '</div><div>' + fixedPointLine + '</div>';
    } else if (msg.type === 'reloadFailed') {
      reloadButton.disabled = false;
      document.getElementById('reloadStatus').textContent = '再読み込みに失敗しました: ' + msg.message;
    }
  });
</script>
</body>
</html>`;
}

export function showSuggestionPanel(
  context: vscode.ExtensionContext,
  model: ProjectModel,
  treeProvider: ElementsTreeProvider,
  formulaName: string
): void {
  const result0 = generateCode(formulaName, model);
  // Webviewパネルにフォーカスが移ると vscode.window.activeTextEditor が一時的に
  // 取得できなくなる場合があるため、パネルを開く前の最後のテキストエディタも保持しておき、
  // 挿入時に activeTextEditor が取れない場合のフォールバックとして使う。
  const lastKnownEditor = vscode.window.activeTextEditor;

  if (result0.status === 'blocked') {
    void vscode.window.showWarningMessage(`コード提案を保留しました（${formulaName}）: ${result0.message}`);
    return;
  }

  let result = result0;

  // 生成に成功した時点で「提案済み」として記録する（FR-26）。ただし却下・未決のままパネルを
  // 閉じた場合は「未提案」に戻す（下のonDidDispose参照）。他の式からの参照(FR-19)が、
  // 実際には使われなかった提案を前提にしてしまわないようにするため。
  model.setGenerationState(formulaName, {
    status: 'proposed',
    resultScale: result.resultScale,
    resultType: result.resultType
  });
  treeProvider.refresh();

  let decided = false;
  const revertProposalIfUndecided = () => {
    if (decided) return;
    const el = model.get(formulaName);
    if (el && el.kind === 'formula' && el.generationState?.status === 'proposed') {
      model.upsertElement({ ...el, generationState: undefined });
      treeProvider.refresh();
    }
  };

  const panel = vscode.window.createWebviewPanel(
    'calcSuggester.suggestion',
    `コード提案: ${formulaName}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  );
  context.subscriptions.push(panel);

  const currentExpression = () => {
    const el = model.get(formulaName);
    return el && el.kind === 'formula' ? el.expression : '';
  };

  panel.webview.html = renderHtml(panel.webview, currentExpression(), result);

  panel.onDidDispose(() => revertProposalIfUndecided());

  panel.webview.onDidReceiveMessage(
    async (msg: { type: string; code?: string; values?: Record<string, number> }) => {
      if (msg.type === 'reject') {
        decided = true;
        revertProposalIfUndecided();
        panel.dispose();
        return;
      }

      if (msg.type === 'reload') {
        // 登録内容（値域・スケール・参照先の式等）が、パネルを開いた後に変更されている
        // 可能性があるため、最新の状態で提案コードを再生成する（FR: 提案パネルの再読み込み）。
        model.reload();
        const fresh = generateCode(formulaName, model);
        if (fresh.status === 'blocked') {
          void panel.webview.postMessage({ type: 'reloadFailed', message: fresh.message });
          return;
        }
        result = fresh;
        model.setGenerationState(formulaName, {
          status: 'proposed',
          resultScale: result.resultScale,
          resultType: result.resultType
        });
        treeProvider.refresh();
        panel.webview.html = renderHtml(panel.webview, currentExpression(), result);
        return;
      }

      if (msg.type === 'recompute') {
        try {
          // 入力欄の値で仕様上の計算結果・固定小数点シミュレーションの両方を再計算する。
          // 登録内容・生成されるコード（statement）自体はこの再計算では変更しない。
          const recomputed = generateCode(formulaName, model, msg.values ?? {});
          if (recomputed.status === 'ok') {
            void panel.webview.postMessage({
              type: 'previewUpdate',
              previewValue: recomputed.previewValue,
              previewError: recomputed.previewError,
              fixedPointRawValue: recomputed.fixedPointRawValue,
              fixedPointPreviewValue: recomputed.fixedPointPreviewValue,
              fixedPointPreviewError: recomputed.fixedPointPreviewError
            });
          } else {
            void panel.webview.postMessage({ type: 'previewUpdate', previewError: recomputed.message, fixedPointPreviewError: recomputed.message });
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          void panel.webview.postMessage({ type: 'previewUpdate', previewError: message, fixedPointPreviewError: message });
        }
        return;
      }

      if (msg.type !== 'insert') return;

      // Webviewにフォーカスがある間は activeTextEditor が取れないことがあるため、
      // パネルを開く前の最後のエディタをフォールバックとして使う。
      const editor = vscode.window.activeTextEditor ?? lastKnownEditor;
      if (!editor) {
        void vscode.window.showErrorMessage('挿入先のエディタが見つかりません。C言語のファイルを開いてカーソル位置を選択してください。');
        return;
      }
      const codeToInsert = msg.code ?? result.statement;
      const insertPosition = editor.selection.active;
      const success = await editor.edit((builder) => {
        builder.insert(insertPosition, codeToInsert);
      });
      if (!success) {
        // editor.edit() は失敗時に例外を投げず false を返すだけなので、必ず結果を確認する。
        // これを確認せずに「挿入済み」として扱うと、実際には何も挿入されていないのに
        // 提案状況だけが進んでしまう（ユーザー報告の不具合の原因）。
        void vscode.window.showErrorMessage(
          'コードの挿入に失敗しました。対象ファイルが読み取り専用になっていないか、エディタがまだ開いているか確認してから、もう一度お試しください。'
        );
        return; // パネルは閉じずに再試行できるようにする
      }

      decided = true;
      model.setGenerationState(formulaName, {
        status: 'inserted',
        resultScale: result.resultScale,
        resultType: result.resultType
      });
      treeProvider.refresh();
      panel.dispose();
    },
    undefined,
    context.subscriptions
  );
}
