// 学習データの持ち出し。
//
// 記録は端末の中に自動で保存している。ただしブラウザのデータ消去・アプリの
// 削除・機種変更だけは、端末の中では防ぎようがない。そのための手段なので、
// 設定の「機種を変えるとき」に畳んで置き、こちらから促すことはしない。
//
// iOS では共有シートから「ファイルに保存」で iCloud Drive に置ける。
// 共有シートが使えない環境では通常のダウンロードに落とす。

import { exportBackup } from "./storage.ts";

function fileName(iso: string): string {
  return `eitango-${iso.slice(0, 10)}.json`;
}

type ShareNavigator = Navigator & { canShare?: (data: ShareData) => boolean };

/** 共有シートにファイルを渡せるか（iOS ならここから iCloud Drive に置ける）。 */
function canShareFiles(): boolean {
  const nav = navigator as ShareNavigator;
  if (typeof nav.share !== "function" || typeof nav.canShare !== "function") return false;
  try {
    return nav.canShare({ files: [new File([""], "t.json", { type: "application/json" })] });
  } catch {
    return false;
  }
}

/** バックアップを書き出す。 */
export async function saveBackup(): Promise<void> {
  const backup = await exportBackup();
  const json = JSON.stringify(backup);
  const name = fileName(backup.exportedAt);

  // iOS はここから「ファイルに保存」→ iCloud Drive に置ける
  if (canShareFiles()) {
    const file = new File([json], name, { type: "application/json" });
    try {
      await (navigator as ShareNavigator).share({ files: [file] });
    } catch (e) {
      // 共有シートを閉じただけなら何もしない
      if (!(e instanceof DOMException && e.name === "AbortError")) throw e;
    }
  } else {
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }
}
