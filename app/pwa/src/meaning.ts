// 意味で判定するモデル (judge.bin, 約10MB) の読み込み。
//
// 最初の1回だけ裏でダウンロードし、端末に置いておく。計算は端末の中だけで行い、
// 解答を外へ送ることはない。読み終わるまでは、今までの判定だけで動く。

import { MeaningJudge } from "../../vocab-core/src/meaning.ts";
import type { Judgement } from "../../vocab-core/src/normalizer.ts";
import url from "./judge.bin?url";

const CACHE = "meaning-judge";

let model: MeaningJudge | null = null;

export async function loadMeaningJudge(): Promise<void> {
  try {
    model = new MeaningJudge(await download());
  } catch (e) {
    // オフラインなど。次に起動したときにまた試す。
    console.warn("意味の判定を読み込めませんでした", e);
  }
}

/** まだ読み込めていなければ "wrong"（＝何も言わない）。 */
export function judgeMeaning(word: string, kana: string): Judgement {
  return model?.judge(word, kana) ?? "wrong";
}

async function download(): Promise<ArrayBuffer> {
  // Service Worker の事前キャッシュには入れない。初回に同じものを2回落とすことになるため。
  const cache = await caches.open(CACHE).catch(() => null);
  const saved = await cache?.match(url);
  if (saved) return saved.arrayBuffer();

  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const copy = res.clone();
  const body = await res.arrayBuffer();
  if (cache) {
    // 名前に中身のハッシュが付くので、名前が違うものは古い版
    for (const old of await cache.keys()) await cache.delete(old);
    await cache.put(url, copy).catch((e) => console.warn("判定モデルを保存できませんでした", e));
  }
  return body;
}
