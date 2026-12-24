// 出題ルールのテスト。1パートを最後まで通しで解かせて、体験として守りたいことを確かめる。
//   npm test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Rng } from "./rng.ts";
import {
  DEFAULT_SCHEDULER_CONFIG, Grade, isNew, newCard, review, Scheduler, type CardState,
} from "./scheduler.ts";
import { applyAnswer, CLEAR_STREAK, GAPS, MAX_STRUGGLING, pickNext, type WordProgress } from "./session.ts";

const vocab = JSON.parse(
  readFileSync(new URL("../../../out/vocabulary.json", import.meta.url), "utf8"),
).words as { id: number; word: string; reading: string; group: number }[];

interface Step { id: number; ok: boolean; isNew: boolean; day: number; wasCleared: boolean }

/** knows(その語を見た回数) が true なら正解する学習者に、パート1を解かせる。 */
function play(knows: (seen: number, rnd: () => number) => boolean, perDay = 50, days = 60) {
  const rng = new Rng(1);
  const rnd = () => rng.below(1_000_000) / 1_000_000;
  const part = vocab.filter((w) => w.group === 1);
  const ids = new Set(part.map((w) => w.id));
  const scheduler = new Scheduler(
    part.map((w, i) => ({ wordId: w.id, word: w.word, reading: w.reading, difficulty: Math.floor(i / 10) })),
    5,
    { ...DEFAULT_SCHEDULER_CONFIG, cooldownWindow: 3 },
  );
  const cards = new Map<number, CardState>(vocab.map((w) => [w.id, newCard(w.id)]));
  const progress = new Map<number, WordProgress>();
  const seen = new Map<number, number>();
  const log: Step[] = [];
  for (let day = 0; day < days; day++) {
    for (let q = 0; q < perDay; q++) {
      const id = pickNext({ scheduler, cards, progress, inPart: (x) => ids.has(x), asked: log.length, today: day });
      if (id === null) break;
      const card = cards.get(id)!;
      const ok = knows(seen.get(id) ?? 0, rnd);
      seen.set(id, (seen.get(id) ?? 0) + 1);
      log.push({ id, ok, isNew: isNew(card), day, wasCleared: (progress.get(id)?.streak ?? 0) >= CLEAR_STREAK });
      cards.set(id, review(card, ok ? Grade.good : Grade.again, day));
      progress.set(id, applyAnswer(progress.get(id), id, ok, log.length, rnd));
    }
  }
  return { log, progress, size: part.length };
}

const cleared = (p: Map<number, WordProgress>) =>
  [...p.values()].filter((x) => x.streak >= CLEAR_STREAK).length;

test("ふつうの学習者がパートを終えられる", () => {
  const { progress, size } = play((n, rnd) => rnd() < [0.3, 0.6, 0.8][Math.min(n, 2)]);
  assert.ok(cleared(progress) > size * 0.9, `クリア ${cleared(progress)}/${size}`);
});

test("まちがえた語はすぐ戻り、同じ語は続けて出ない", () => {
  const { log } = play((n, rnd) => rnd() < [0.3, 0.6, 0.8][Math.min(n, 2)], 100, 3);
  const gaps: number[] = [];
  log.forEach((s, i) => {
    const next = log.findIndex((t, j) => j > i && t.id === s.id);
    if (next < 0) return;
    assert.ok(next - i >= 2, `${i}問目の語がすぐ次に出た`);
    if (!s.ok) gaps.push(next - i);
  });
  gaps.sort((a, b) => a - b);
  assert.ok(gaps[gaps.length >> 1] <= GAPS[0][1] + 4, `まちがい後の間隔の中央値 ${gaps[gaps.length >> 1]}`);
});

test("覚えていない語を抱えすぎない", () => {
  const { log } = play(() => false, 100, 1);
  assert.equal(new Set(log.map((s) => s.id)).size, MAX_STRUGGLING);
});

test("知っている語は2回で終わる", () => {
  const { log, size } = play(() => true, 1000, 1);
  assert.equal(log.length, size * 2);
});

test("前回と同じ順番で戻ってこない", () => {
  const { log } = play((n, rnd) => rnd() < 0.9, 1000, 1);
  const last = new Map<number, number>();
  let same = 0, total = 0;
  for (let i = 0; i + 1 < log.length; i++) {
    const prev = last.get(log[i].id);
    if (prev !== undefined) { total++; if (prev === log[i + 1].id) same++; }
    last.set(log[i].id, log[i + 1].id);
  }
  assert.ok(same / total < 0.15, `同じ語が続いた割合 ${same}/${total}`);
});

test("クリアした語も、日をあけて復習に出る", () => {
  const { log } = play(() => true, 1000, 30);
  const reviewed = new Set(log.filter((s) => s.wasCleared && s.day > 0).map((s) => s.id));
  assert.equal(reviewed.size, 100);
});

test("復習でまちがえても、1回思い出せばクリアに戻る", () => {
  const done: WordProgress = { wordId: 1, streak: 3, misses: 0, wrongStreak: 0, dueAt: 0 };
  const missed = applyAnswer(done, 1, false, 10);
  assert.equal(applyAnswer(missed, 1, true, 20).streak, CLEAR_STREAK);
});
