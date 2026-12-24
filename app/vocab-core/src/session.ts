// アプリの出題ルール。「次にどの語を出すか」と「解答で何が変わるか」だけを持つ。
//
// 画面にも保存領域にも触らないので、session.test.ts で通しの学習を試せる。
//
//   ・覚えている最中の語は「解いた問題数」で数える。まちがえたらすぐ戻し、
//     正解するたびに間隔を広げる
//   ・クリアした語は FSRS の復習日（日付）で戻す。覚えたきりにしない

import { isNew, type CardState, type NextWordOptions, type Scheduler } from "./scheduler.ts";

/** この回数だけ連続で正解したらクリア。 */
export const CLEAR_STREAK = 3;

/**
 * 次に出すまで空ける問題数の幅 [最小, 最大]。添字は解答後の連続正解数。
 *
 * 幅を持たせるのは、固定にすると前回と同じ並びで戻ってきて、
 * 意味ではなく順番で答えられてしまうため。
 */
export const GAPS: readonly (readonly [number, number])[] = [
  [4, 8],
  [12, 22],
  [30, 50],
];

/** まだ一度も正解できていない語をこれだけ抱えたら、新しい語を足さない。 */
export const MAX_STRUGGLING = 7;

/** 復習日の来たクリア済みの語は、この問題数に1回だけ混ぜる。 */
export const REVIEW_EVERY = 3;

/** 1語ぶんの「クリアまでの進み具合」。 */
export interface WordProgress {
  wordId: number;
  /** 連続正解数。まちがえたら 0 に戻る。 */
  streak: number;
  /** まちがえた回数の累計（苦手な語の表示に使う） */
  misses: number;
  /**
   * 連続してまちがえた回数。正解したら 0 に戻る。
   * 累計の misses では、昔つまずいた語といま詰まっている語が区別できない。
   */
  wrongStreak?: number;
  /** 次に出してよくなる時点（解いた問題数）。古いデータには無く、0 とみなす。 */
  dueAt?: number;
}

export interface SessionState {
  scheduler: Scheduler;
  /** 全単語のカード */
  cards: ReadonlyMap<number, CardState>;
  progress: ReadonlyMap<number, WordProgress>;
  /** いま選んでいるパートの語か */
  inPart: (wordId: number) => boolean;
  /** これまでに解いた問題数 */
  asked: number;
  today: number;
}

/** 次に出す語。出すものが無ければ null（パート完了、復習もなし）。 */
export function pickNext(s: SessionState): number | null {
  const learning: number[] = [];
  const reviews: number[] = [];
  let hasNew = false;
  let struggling = 0;
  const dueAt = (id: number) => s.progress.get(id)?.dueAt ?? 0;

  for (const [id, card] of s.cards) {
    if (isNew(card)) {
      hasNew ||= s.inPart(id);
      continue;
    }
    const streak = s.progress.get(id)?.streak ?? 0;
    if (streak >= CLEAR_STREAK) {
      // 復習は、選んでいないパートの語も出す。出さないと先へ進むほど忘れていく。
      if (card.dueDay <= s.today) reviews.push(id);
    } else if (s.inPart(id)) {
      learning.push(id);
      if (streak === 0) struggling++;
    }
  }

  const pick = (ids: readonly number[]): number | null => {
    const allowed = new Set(ids);
    const exclude = new Set([...s.cards.keys()].filter((id) => !allowed.has(id)));
    return ask({ exclude, introduceNew: false });
  };
  const ask = (options: NextWordOptions) =>
    s.scheduler.nextWord(s.cards, s.today, 0, { ignoreDue: true, ...options });

  if (reviews.length > 0 && s.asked % REVIEW_EVERY === REVIEW_EVERY - 1) return pick(reviews);

  const due = learning.filter((id) => dueAt(id) <= s.asked);
  if (due.length > 0) return pick(due);
  if (hasNew && struggling < MAX_STRUGGLING) return ask({ introduceNew: true });
  if (reviews.length > 0) return pick(reviews);
  // 予定の来た語も足せる語も無い。予定の早い数語から選ぶ。
  // 1語に絞ると、直前に出た語しか残っていないときに同じ語が続いてしまう。
  if (learning.length > 0) {
    return pick(learning.sort((a, b) => dueAt(a) - dueAt(b)).slice(0, 4));
  }
  return null;
}

/**
 * 1問ぶんの解答を反映した、新しい進み具合を返す。
 *
 * @param asked  この1問を含めた、解いた問題数
 * @param random 0以上1未満の乱数
 */
export function applyAnswer(
  before: WordProgress | undefined,
  wordId: number,
  accepted: boolean,
  asked: number,
  random: () => number = Math.random,
): WordProgress {
  const old = before?.streak ?? 0;
  let streak: number;
  if (accepted) {
    // 初見で正解した語はもともと知っている。確認はあと1回だけにする。
    streak = before ? old + 1 : CLEAR_STREAK - 1;
  } else {
    // 復習でまちがえた語は、思い出せばすぐクリアに戻す。
    streak = 0;
    if (old >= CLEAR_STREAK) streak = CLEAR_STREAK - 1;
  }
  const [min, max] = accepted ? GAPS[Math.min(streak, GAPS.length - 1)] : GAPS[0];
  return {
    wordId,
    streak,
    misses: (before?.misses ?? 0) + (accepted ? 0 : 1),
    wrongStreak: accepted ? 0 : (before?.wrongStreak ?? 0) + 1,
    dueAt: asked + min + Math.floor(random() * (max - min + 1)),
  };
}
