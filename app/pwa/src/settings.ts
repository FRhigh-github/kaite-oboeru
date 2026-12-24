// 設定画面。
//
// **出典表示はライセンス上の必須要件**（CC BY-SA 4.0 / EDRDG）。
// EDRDG のライセンスは起動画面での言及では不十分で、
// メニューから開ける独立した画面での表示を求めている。削除しないこと。

import type { App } from "./app.ts";
import { saveBackup } from "./backup.ts";
import { speak } from "./speech.ts";
import {
  clearAll,
  importBackup,
  persistState,
  saveMeta,
  type Backup,
  type PersistState,
} from "./storage.ts";
import { escapeHtml } from "./study.ts";

export async function renderSettings(
  app: App,
  root: HTMLElement,
  baseUrl: string,
  reload: () => void,
): Promise<void> {
  root.innerHTML = `
    <h2>設定</h2>

    <div class="card">
      <h3>学習の記録</h3>
      <p class="note">答えるたびに、この端末に自動で保存しています。</p>
      <p class="note" data-role="persist"></p>
      <details class="fold">
        <summary>機種を変えるとき</summary>
        <p class="note">前の端末で書き出し、新しい端末で読み込みます。</p>
        <div class="settings-actions">
          <button class="secondary" data-action="export">書き出す</button>
          <button class="secondary" data-action="import">読み込む</button>
        </div>
      </details>
      <input type="file" accept="application/json,.json" hidden data-role="file" />
    </div>

    <div class="card">
      <h3>キーボード</h3>
      <label class="toggle-row">
        <span>連打で あ→い→う（トグル入力）</span>
        <input type="checkbox" data-role="toggle-input"
               ${app.meta.toggleInput ? "checked" : ""} />
      </label>
      <p class="note">切ると、タップは中央の文字だけ。ほかの文字はフリックで入れます。</p>
    </div>

    <div class="card">
      <h3>まちがえたとき</h3>
      <label class="toggle-row">
        <span>模範解答を書き取ってから次へ</span>
        <input type="checkbox" data-role="retype"
               ${app.meta.retypeOnWrong ? "checked" : ""} />
      </label>
      <p class="note">正しい答えを見ながら打ち直します。打てたら自動で次に進みます。</p>
    </div>

    <div class="card">
      <h3>発音</h3>
      <label class="toggle-row">
        <span>自動で読み上げる</span>
        <input type="checkbox" data-role="speech"
               ${app.meta.speechEnabled ? "checked" : ""} />
      </label>

      <div class="slider-row">
        <div class="slider-head">
          <span>音量</span>
          <span data-role="volume-value">${Math.round(app.meta.speechVolume * 100)}%</span>
        </div>
        <div class="slider-line">
          <input type="range" min="0" max="100" step="5" data-role="volume"
                 value="${Math.round(app.meta.speechVolume * 100)}" />
          <button class="icon-btn" data-action="test-speech"
                  aria-label="音量を試す">🔊</button>
        </div>
      </div>
    </div>

    <div class="card">
      <h3>このアプリ</h3>
      <p class="note">
        ${app.vocabulary.words.length} 語 ・ ${escapeHtml(app.meta.dayZero)} から ${app.today} 日目
      </p>
    </div>

    <div class="card">
      <h3>出典・ライセンス</h3>
      <div class="attribution" data-role="attribution">読み込み中…</div>
    </div>

    <div class="card">
      <h3>データの消去</h3>
      <p class="warning">取り消せません</p>
      <div class="settings-actions" style="margin-top:14px">
        <button class="secondary danger" data-action="clear">消去する</button>
      </div>
    </div>
  `;

  const fileInput = root.querySelector<HTMLInputElement>('[data-role="file"]')!;

  const persistText: Record<PersistState, string> = {
    persisted: "空き容量が減っても消えません。",
    denied: "空き容量が減ると、消えることがあります。",
    unsupported: "",
  };
  root.querySelector<HTMLElement>('[data-role="persist"]')!.textContent =
    persistText[await persistState()];

  root.querySelector<HTMLInputElement>('[data-role="toggle-input"]')!
    .addEventListener("change", async (e) => {
      const on = (e.target as HTMLInputElement).checked;
      app.meta = { ...app.meta, toggleInput: on };
      await saveMeta(app.meta);
    });

  root.querySelector<HTMLInputElement>('[data-role="retype"]')!
    .addEventListener("change", async (e) => {
      app.meta = { ...app.meta, retypeOnWrong: (e.target as HTMLInputElement).checked };
      await saveMeta(app.meta);
    });

  root.querySelector<HTMLInputElement>('[data-role="speech"]')!
    .addEventListener("change", async (e) => {
      const on = (e.target as HTMLInputElement).checked;
      app.meta = { ...app.meta, speechEnabled: on };
      await saveMeta(app.meta);
    });

  // 音量。つまみを動かしている間は表示だけ更新し、離したときに保存する。
  const volume = root.querySelector<HTMLInputElement>('[data-role="volume"]')!;
  const volumeValue = root.querySelector<HTMLElement>('[data-role="volume-value"]')!;
  volume.addEventListener("input", () => {
    volumeValue.textContent = `${volume.value}%`;
  });
  volume.addEventListener("change", async () => {
    app.meta = { ...app.meta, speechVolume: Number(volume.value) / 100 };
    await saveMeta(app.meta);
    // その場で聞いて決められるようにする
    speak("volume", app.meta.speechVolume);
  });

  root.querySelector<HTMLButtonElement>('[data-action="test-speech"]')!
    .addEventListener("click", () => {
      speak("example", Number(volume.value) / 100);
    });

  root.querySelector<HTMLButtonElement>('[data-action="export"]')!
    .addEventListener("click", async () => {
      try {
        await saveBackup();
      } catch (e) {
        alert(`書き出せませんでした: ${e instanceof Error ? e.message : e}`);
      }
    });

  root.querySelector<HTMLButtonElement>('[data-action="import"]')!
    .addEventListener("click", () => fileInput.click());

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const backup = JSON.parse(await file.text()) as Backup;
      if (!confirm("この端末の記録を、読み込むファイルの記録で置き換えます。よろしいですか？")) {
        return;
      }
      await importBackup(backup);
      alert("読み込みました。");
      reload();
    } catch (e) {
      alert(`読み込めませんでした: ${e instanceof Error ? e.message : e}`);
    } finally {
      fileInput.value = "";
    }
  });

  root.querySelector<HTMLButtonElement>('[data-action="clear"]')!
    .addEventListener("click", async () => {
      if (!confirm("学習データをすべて消去します。取り消せません。よろしいですか？")) return;
      if (!confirm("本当によろしいですか？")) return;
      await clearAll();
      reload();
    });

  // 出典表示（ライセンス必須項目）
  const target = root.querySelector<HTMLElement>('[data-role="attribution"]')!;
  try {
    const res = await fetch(`${baseUrl}data/ATTRIBUTION.md`);
    target.innerHTML = renderMarkdownLite(await res.text());
  } catch {
    target.textContent =
      "出典情報を読み込めませんでした。ネットワークに接続して再度お試しください。";
  }
}

/**
 * 出典表示のためだけの最小限の Markdown 描画。
 * 見出し・リンク・箇条書きだけを扱う。汎用の Markdown 処理ではない。
 */
function renderMarkdownLite(md: string): string {
  return md
    .split("\n")
    .map((line) => {
      const escaped = escapeHtml(line)
        .replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
      if (line.startsWith("### ")) return `<div style="font-weight:600;margin-top:12px">${escaped.slice(4)}</div>`;
      if (line.startsWith("## ")) return `<div style="font-weight:600;margin-top:14px">${escaped.slice(3)}</div>`;
      if (line.startsWith("# ")) return `<div style="font-weight:600;font-size:15px">${escaped.slice(2)}</div>`;
      if (line.startsWith("- ")) return `<div style="margin-left:1em">・${escaped.slice(2)}</div>`;
      return escaped;
    })
    .join("\n");
}
