import "./style.css";
import { registerSW } from "virtual:pwa-register";

import { boot, type App } from "./app.ts";
import { flush, renderStudy } from "./study.ts";
import { renderGroups } from "./groups.ts";
import { renderHome } from "./home.ts";
import { renderStats } from "./stats.ts";
import { renderSettings } from "./settings.ts";
import { loadMeaningJudge } from "./meaning.ts";
import { initSpeech } from "./speech.ts";
import { dayIndex, requestPersist } from "./storage.ts";

const BASE = import.meta.env.BASE_URL;

type ViewName = "study" | "stats" | "settings";

// パート選択は「学習」タブの中に入れてある。
// 別タブに分けると、どちらを開けばよいか分かりにくいため。
const TABS: { name: ViewName; icon: string; label: string }[] = [
  { name: "study", icon: "✏️", label: "学習" },
  { name: "stats", icon: "📊", label: "統計" },
  { name: "settings", icon: "⚙️", label: "設定" },
];

let app: App | null = null;
let currentView: ViewName = "study";

const root = document.getElementById("app")!;

function shell(): { view: HTMLElement } {
  root.innerHTML = `
    <main id="view"></main>
    <nav class="tabbar">
      ${TABS.map(
        (t) => `
        <button data-view="${t.name}">
          <span class="tab-icon">${t.icon}</span>${t.label}
        </button>`,
      ).join("")}
    </nav>`;

  for (const btn of root.querySelectorAll<HTMLButtonElement>("[data-view]")) {
    btn.addEventListener("click", () => {
      currentView = btn.dataset.view as ViewName;
      render();
    });
  }
  return { view: root.querySelector<HTMLElement>("#view")! };
}

let view: HTMLElement;

// オフライン動作のための Service Worker。新しい版が届いたら render() が取り込む。
let updateReady = false;
const applyUpdate = registerSW({
  immediate: true,
  onNeedRefresh() {
    updateReady = true;
    if (app && currentView === "study" && app.homeOpen) render();
  },
});

function render(): void {
  if (!app) return;
  // 新しい版は、問題を解いていないホーム画面でだけ取り込む（読み直しが入る）。
  if (updateReady && currentView === "study" && app.homeOpen) {
    updateReady = false;
    void applyUpdate();
  }
  // アプリを開いたまま日をまたぐことがあるので、描くたびに数え直す。
  app.today = dayIndex(app.meta.dayZero);
  for (const btn of root.querySelectorAll<HTMLButtonElement>("[data-view]")) {
    if (btn.dataset.view === currentView) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }
  view.scrollTop = 0;

  // 出題画面だけは1画面に収める。指の位置を変えずに答え続けられるよう、
  // スクロールで問題やキーボードが動かないようにする。
  const fixedHeight = currentView === "study" && !app.partPickerOpen && !app.homeOpen;
  view.classList.toggle("fixed", fixedHeight);

  switch (currentView) {
    case "study":
      // ホーム →（はじめる）→ パート選択 →（選ぶ）→ 学習。
      // 学習に入ったあとは、このタブはずっと学習画面のまま。
      if (app.homeOpen) renderHome(app, view, render);
      else if (app.partPickerOpen) renderGroups(app, view, render);
      else renderStudy(app, view, render);
      break;
    // 統計と設定は保存領域を読んでから描くので、描き終わったときには
    // 別のタブに移っているかもしれない。そのまま書き込むと、移った先の
    // 画面を上書きしてしまうので、ずれていたら描き直す。
    case "stats":
      void renderStats(app, view).then(() => {
        if (currentView !== "stats") render();
      });
      break;
    case "settings":
      void renderSettings(app, view, BASE, reload).then(() => {
        if (currentView !== "settings") render();
      });
      break;
  }
}

async function reload(): Promise<void> {
  root.innerHTML = '<div class="loading">読み込み中…</div>';
  await start();
}

async function start(): Promise<void> {
  try {
    app = await boot(BASE);
  } catch (e) {
    root.innerHTML = `
      <div class="empty">
        <p>起動できませんでした。</p>
        <p style="font-size:14px">${e instanceof Error ? e.message : String(e)}</p>
      </div>`;
    return;
  }
  ({ view } = shell());
  render();
}

// 日をまたいで戻ってきたとき、ホームと統計の「今日」を描き直す。
document.addEventListener("visibilitychange", () => {
  // 保存しそこねた解答があれば、閉じられる前にもう一度書く
  if (app?.unsaved.length) void flush(app);
  if (document.hidden || !app) return;
  if (currentView === "stats" || (currentView === "study" && app.homeOpen)) render();
});

// 読み上げ音声は非同期に揃うので先に用意しておく
initSpeech();

// 学習データがブラウザに消されないよう、起動のたびに永続モードを要求する。
// 断られてもアプリは動くので結果は見ない（状態は設定画面で確認できる）。
void requestPersist();

// 意味の判定は大きいので、画面を出したあとに裏で読み込む
void start().then(loadMeaningJudge);
