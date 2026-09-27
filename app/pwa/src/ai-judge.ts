// まちがい判定の見直しを AI に頼む。
//
// なぜ要るのか:
// `judge()` は正規化して照合するだけなので、字面の違う同義語を拾えない。
// `anybody` に「だれでも」と答えても、許容解が「だれかれ」しか無ければ不正解になる。
// 許容解のリストを増やす方向では原理的に潰しきれないので、
// **ローカル判定が不正解を出したときだけ**、意味で見直してもらう。
//
// 使うのは TypeSafe の Jev。文章を書かせるモデルではなく、
// こちらが定義した質問に確率だけ返す。判定用途なので都合がよく、
// 1問あたり数百トークンなので費用はほぼ発生しない。
//
// 設計上の約束:
//   ・正解側には触らない。あたった答えを AI に覆させない。
//     こうしておけば `judge()` の差分テストはそのまま意味を持ち続ける。
//   ・失敗したらローカルの結果をそのまま使う。オフラインでも学習は止まらない。
//   ・待たせるのは一瞬だけ。時間切れは不正解のままにする。

import type { Judgement } from "../../vocab-core/src/normalizer.ts";

/**
 * 問い合わせ先。ビルド時に決まる（vite.config.ts の define）。
 *
 * TypeSafe の API は CORS ヘッダを返さないので、ブラウザから直接は呼べない。
 * `npm run dev` のあいだは dev サーバーのプロキシ経由になる。
 * 本番で動かすには中継サーバー（Cloudflare Worker など）が要る。
 */
declare const __JEV_ENDPOINT__: string;
const ENDPOINT =
  typeof __JEV_ENDPOINT__ === "string"
    ? __JEV_ENDPOINT__
    : "https://api.typesafe.ai/v1/systemone";
const MODEL = "jev-latest";

/**
 * 待つ上限。これを超えたらローカルの判定で進める。
 *
 * 出題のテンポが崩れるほうが、同義語を1件取りこぼすより痛い。
 */
const TIMEOUT_MS = 2500;

/** これ以上なら正解にする。 */
const CORRECT_AT = 0.8;
/** これ以上なら「惜しい」にして、認めるかどうかを本人に委ねる。 */
const UNSURE_AT = 0.5;

export interface AiJudgeInput {
  /** 出題された英単語 */
  word: string;
  /** 品詞（名詞と動詞で訳が変わるので渡す） */
  pos: string;
  /** 用意してある許容解 */
  answers: readonly string[];
  /** ユーザーが打った答え */
  input: string;
}

interface NoulAnswer {
  type: "noul";
  noul: number;
}

interface SystemOneResponse {
  answers?: { acceptable?: NoulAnswer };
}

/**
 * 不正解とされた答えを見直す。
 *
 * @returns 判定を上書きするなら新しい判定、そのままなら `null`。
 *          通信できなかった場合も `null` を返す（黙ってローカル判定に従う）。
 */
export async function reviewWrongAnswer(
  apiKey: string,
  q: AiJudgeInput,
): Promise<Judgement | null> {
  if (!apiKey || !q.input) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: MODEL,
        state: {
          english: q.word,
          partOfSpeech: q.pos,
          expectedAnswers: q.answers,
          userAnswer: q.input,
        },
        questions: {
          acceptable: {
            type: "noul",
            instructions:
              "userAnswer は、english（partOfSpeech の用法）の日本語訳として" +
              "正解と認めてよいか。expectedAnswers は用意してある正解例だが、" +
              "そこに無い言い方でも意味が合っていれば認めてよい。" +
              "答えはひらがなで書かれているので、表記や送り仮名の揺れは問わない。" +
              "意味が違うもの、英単語と無関係なもの、単語になっていないものは認めない。",
          },
        },
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as SystemOneResponse;
    const noul = data.answers?.acceptable?.noul;
    if (typeof noul !== "number") return null;
    if (noul >= CORRECT_AT) return "correct";
    if (noul >= UNSURE_AT) return "unsure";
    return null;
  } catch {
    // オフライン・時間切れ・CORS 拒否。どれもローカル判定で進めればよい。
    return null;
  } finally {
    clearTimeout(timer);
  }
}
