import { defineConfig, loadEnv } from "vite";
import { VitePWA } from "vite-plugin-pwa";

// GitHub Pages のサブディレクトリに置く場合はここを "/リポジトリ名/" にする。
const base = process.env.PWA_BASE ?? "/";

export default defineConfig(({ command, mode }) => {
  // ブラウザで試すときだけ、.env.local の JEV_KEY を使えるようにする。
  //
  // **本番ビルドでは必ず空文字にする。** ここを素通しにすると APIキーが
  // 配布用の JS に焼き込まれ、GitHub Pages から誰にでも読まれてしまう。
  // 本番で AI の見直しを使うときは、設定画面から各自でキーを入れる。
  const devKey = command === "serve" ? (loadEnv(mode, process.cwd(), "").JEV_KEY ?? "") : "";

  return {
  base,
  define: {
    __DEV_JEV_KEY__: JSON.stringify(devKey),
    // 開発中だけ下のプロキシ経由にする。
    // TypeSafe の API は CORS ヘッダを返さないので、ブラウザから直接は呼べない
    // （実測: preflight に Access-Control-Allow-Origin が無く弾かれる）。
    // 本番で使うには中継サーバーが要る。ここはその差し替え口。
    __JEV_ENDPOINT__: JSON.stringify(
      command === "serve" ? "/jev/v1/systemone" : "https://api.typesafe.ai/v1/systemone",
    ),
  },
  server: {
    // ロジック層 (app/vocab-core) をプロジェクト外から import するため
    fs: { allow: [".."] },
    proxy: {
      // ブラウザで試すための中継。dev サーバーが代わりに叩くので CORS が要らない。
      "/jev": {
        target: "https://api.typesafe.ai",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/jev/, ""),
      },
    },
  },
  plugins: [
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["icons/apple-touch-icon.png"],
      manifest: {
        name: "英単語 — 書いて覚える",
        short_name: "英単語",
        description: "選択肢ではなく入力で答える、間隔反復の英単語アプリ",
        lang: "ja",
        start_url: base,
        scope: base,
        display: "standalone",
        orientation: "portrait",
        background_color: "#c69c6d",
        theme_color: "#c69c6d",
        icons: [
          { src: "icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icons/icon-512.png", sizes: "512x512", type: "image/png" },
          {
            src: "icons/icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        // 単語データが 700KB 近いので既定の上限(2MB)内に収まるよう明示しておく
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        globPatterns: ["**/*.{js,css,html,png,svg,json,md}"],
      },
    }),
  ],
  };
});
