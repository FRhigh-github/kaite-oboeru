# 英単語 — 作業のきまり

概要は `README.md`、判定と出題は `docs/engine.md`、画面は `docs/app.md`、単語データは `docs/data-pipeline.md`。

## 作業者に守らせること
- 報告・返事・docs は日本語（コードの識別子・コマンドはそのまま）。
- ponytail のルール: 既存のコードと部品を先に使う。頼まれていない機能・抽象化・設定を足さない。最小の差分で全部仕上げる。
- 自分の worktree・ブランチの中だけで作業する。main へのマージは監督がする。
- 常駐しているアプリ・本番の出力フォルダーは触らない。確かめるときは自分用のフォルダーにビルドする。
- 常駐アプリを起動し直すのは監督だけ。セッションのシェルの子にしない（Windows なら `explorer.exe <フルパス>` で起動する）。
- git はローカルだけ。push しない（main への push で GitHub Pages に公開される）。

## このプロジェクトで壊してはいけないもの
- `data/word_ids.json`: 学習記録がこの番号で端末に保存されている。消さない、番号を変えない。
- `data/manual_overrides.json`: 手で直した訳。ファイルごと置き換えない。
- `normalizer` と `scheduler` は Python（`pipeline/`）が参照実装。TypeScript と両方を直し、step5・step6 で `out/*_testcases.json` を作り直す。
- `.env.local` は秘密。読んで表示しない、コミットしない、ビルドに埋め込まない。

## 確認の方法
```bash
cd pipeline && py test_normalizer.py && py test_scheduler.py && py test_export.py
cd app/vocab-core && npm test
cd app/pwa && node node_modules/typescript/bin/tsc --noEmit && npx vite build --outDir <自分用のフォルダー>
```
- worktree には `node_modules` `build/` `sources/` が無い（git 管理外）。`app/pwa` で `npm ci` してから確かめる。
- 単語データを変えたら `app/pwa` で `npm run sync-data`。
- 見た目を変えたら、PC幅と 375px 幅でスクリーンショットを撮って確かめる。
