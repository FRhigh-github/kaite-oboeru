"""step4: JMdict のタグを使って訳語を機械的に選別する（LLM 不使用・コスト0）.

JMdict は語義ごとに misc / field タグを持つので、
古語・俗語・専門用語・固有名詞をタグで落とせる。
（例: dear の候補にある「州」は arch = 古語 タグ付きなので落ちる）

入力: build/wordlist.json, build/glosses.json
出力: build/refined.json
"""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from collections import Counter
from difflib import SequenceMatcher

from config import (
    BUILD,
    DEMOTE_MISC,
    DROP_ANY_FIELD,
    DROP_MISC,
    MAX_ACCEPTED,
    MAX_NEAR,
    MAX_READING_LEN,
    MIN_READING_LEN,
    OVERRIDES_PATH,
    TODO_PATH,
)
from normalizer import normalize
from step3_extract_glosses import _is_katakana_only, candidate_score

# JMdict の品詞タグ → アプリで使う品詞。上から順に判定する。
POS_MAP = [
    (("adj-i", "adj-na", "adj-no", "adj-t", "adj-f", "adj-pn", "adj-ku",
      "adj-shiku", "adj-nari"), "adjective"),
    (("adv", "adv-to"), "adverb"),
    (("conj",), "conjunction"),
    (("prt",), "particle"),
    (("int",), "interjection"),
    (("pref", "suf"), "affix"),
    (("exp",), "expression"),
]


def classify_pos(pos_tags: list[str]) -> str:
    for tags, label in POS_MAP:
        if any(t in tags for t in pos_tags):
            return label
    # 動詞は v1 / v5r / vs / vk ... と多様なので接頭辞で判定
    if any(t.startswith("v") for t in pos_tags):
        return "verb"
    return "noun"


def keep(c: dict, *, allow_field: bool, allow_demoted: bool,
         allow_exp: bool) -> bool:
    misc = set(c["misc"])
    if misc & DROP_MISC:
        return False
    if not allow_demoted and misc & DEMOTE_MISC:
        return False
    if DROP_ANY_FIELD and not allow_field and c["field"]:
        return False
    # 長すぎる読みは単語ではなく句（「歴史の一ページ」など）
    if not MIN_READING_LEN <= len(c["reading"]) <= MAX_READING_LEN:
        return False
    # 慣用表現は単語の訳としては避けたいが、
    # sick →「具合が悪い」のようにこれしか無い語もあるので緩和段階で拾う。
    if not allow_exp and "exp" in c["pos"]:
        return False
    return True


def rank_key(c: dict, word: str):
    # step3 と同じスコアで並べる。
    # sense_index（何番目の語義か）が最も効き、周辺的な語義を代表訳にしない。
    return (candidate_score(c, word), not c["exact"], len(c["reading"]))


# かな → 子音。英語の綴りと音の骨組みを比べるためだけに使う。
_KANA_CONSONANT = {
    **dict.fromkeys("かきくけこ", "k"), **dict.fromkeys("がぎぐげご", "g"),
    **dict.fromkeys("さしすせそ", "s"), **dict.fromkeys("ざじずぜぞぢづ", "s"),
    **dict.fromkeys("たちつてと", "t"), **dict.fromkeys("だでど", "d"),
    **dict.fromkeys("なにぬねのん", "n"), **dict.fromkeys("はひふへほ", "h"),
    **dict.fromkeys("ばびぶべぼゔ", "b"), **dict.fromkeys("ぱぴぷぺぽ", "p"),
    **dict.fromkeys("まみむめも", "m"), **dict.fromkeys("らりるれろ", "r"),
}
_SPELL = [("tion", "sn"), ("sion", "sn"), ("ph", "h"), ("th", "s"), ("sh", "s"),
          ("ch", "t"), ("ck", "k"), ("gh", ""), ("x", "ks"), ("l", "r"),
          ("v", "b"), ("f", "h"), ("q", "k"), ("j", "s"), ("z", "s"),
          (r"c(?=[eiy])", "s"), ("c", "k"), (r"g(?=[eiy])", "s")]


def is_transliteration(display: str, reading: str, word: str) -> bool:
    """tonight →「トゥナイト」のように、英語をそのままカナ読みした語か.

    意味を知らなくても答えられるので、正解にも準正解にもしない。
    objective →「ゴール」のような、別の語の外来語は意味が分かっているので残す。
    """
    # ＭＡＤ や ＳＴＥＭ のような英字のままの見出しは、訳になっていない。
    if unicodedata.normalize("NFKC", display).isascii():
        return True
    # 「ネグる」「リラックスする」も、語幹はカナ読み。
    if not _is_katakana_only(re.sub("[ぁ-ん]+$", "", display)):
        return False
    kana = "".join(_KANA_CONSONANT.get(ch, "") for ch in reading)
    spell = word
    for pat, rep in _SPELL:
        spell = re.sub(pat, rep, spell)
    spell = re.sub(r"[aeiouwy]", "", spell)
    spell = re.sub(r"(.)\1+", r"\1", spell)
    return SequenceMatcher(None, kana, spell).ratio() >= 0.6


# (専門分野を許すか, 口語を許すか, 慣用表現を許すか) を段階的に緩める
RELAXATION = [
    (False, False, False),
    (False, True, False),
    (False, True, True),
    (True, True, True),
]


def select(cands: list[dict], word: str) -> list[dict] | None:
    """段階的に条件を緩めながら候補を絞る."""
    for allow_field, allow_demoted, allow_exp in RELAXATION:
        kept = [c for c in cands
                if keep(c, allow_field=allow_field,
                        allow_demoted=allow_demoted, allow_exp=allow_exp)]
        if kept:
            return sorted(kept, key=lambda c: rank_key(c, word))
    return None


def main() -> int:
    print("step4: JMdict のタグで訳語を選別します（LLM 不使用）\n")

    wordlist = json.loads((BUILD / "wordlist.json").read_text(encoding="utf-8"))
    glosses = json.loads((BUILD / "glosses.json").read_text(encoding="utf-8"))

    refined: dict[str, dict] = {}
    dropped_all, no_candidates = [], []
    relaxed = 0

    # 難易度は頻度順の五分位で近似する（LLM を使わないため）。
    # FSRS の初期難易度として使う分には相対順序が保たれていれば十分。
    n = len(wordlist)
    difficulty_of = {e["word"]: min(5, 1 + (i * 5) // n)
                     for i, e in enumerate(wordlist)}

    for entry in wordlist:
        word = entry["word"]
        cands = glosses.get(word, {}).get("candidates", [])
        if not cands:
            no_candidates.append(word)
            continue

        # カナ読みを外す。cup →「カップ」のように、それしか訳が無い語では残す。
        meaningful = [c for c in cands
                      if not is_transliteration(c["display"], c["reading"], word)]
        if select(meaningful, word):
            cands = meaningful

        picked = select(cands, word)
        if not picked:
            dropped_all.append(word)
            continue
        if any(c["field"] for c in picked[:1]):
            relaxed += 1

        best = picked[0]

        # 判定用の読み。正規化後の重複を除く。
        answers, seen = [], set()
        for c in picked:
            key = normalize(c["reading"])
            if not key or key in seen:
                continue
            seen.add(key)
            answers.append(c["reading"])
            if len(answers) >= MAX_ACCEPTED:
                break

        # 準正解（△）。許容解に入りきらなかった候補と、タグで落とした候補。
        # 「意味は近いが代表訳ではない」ものを拾うのが目的なので、
        # ○ の選別より基準を緩める。○ には決してしないので過剰でも害は小さい。
        near = []
        loose = sorted(
            (c for c in cands
             if keep(c, allow_field=True, allow_demoted=True, allow_exp=True)),
            key=lambda c: rank_key(c, word))
        for c in loose:
            key = normalize(c["reading"])
            if not key or key in seen:
                continue
            seen.add(key)
            near.append(c["reading"])
            if len(near) >= MAX_NEAR:
                break

        refined[word] = {
            "meaning": best["display"],      # 表示用（漢字 or かな）
            "reading": best["reading"],      # 代表の読み
            "answers": answers,              # 判定用（ひらがな）
            "near": near,                    # 準正解（△にする読み）
            "pos": classify_pos(best["pos"]),
            "difficulty": difficulty_of[word],
        }

    # --- 手動オーバーライドを適用（ルールで拾えない分の逃げ道） ---
    applied = 0
    if OVERRIDES_PATH.exists():
        overrides = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8"))
        for word, ov in overrides.items():
            if not ov.get("answers"):
                continue  # 未記入のテンプレートは無視
            base = refined.get(word, {})
            # ルールで選んだ訳は確度が低いので、捨てずに準正解へ回す。
            # まったくの誤訳なら near を [] と書いて消す。
            ok = {normalize(a) for a in ov["answers"]}
            rest = [r for r in base.get("answers", []) + base.get("near", [])
                    if normalize(r) not in ok][:MAX_NEAR]
            refined[word] = {
                "meaning": ov.get("meaning") or base.get("meaning") or ov["answers"][0],
                "reading": ov.get("reading") or ov["answers"][0],
                "answers": ov["answers"],
                "near": ov.get("near", rest),
                "pos": ov.get("pos") or base.get("pos", "noun"),
                "difficulty": ov.get("difficulty") or difficulty_of.get(word, 3),
            }
            applied += 1

    out_path = BUILD / "refined.json"
    out_path.write_text(
        json.dumps(refined, ensure_ascii=False, indent=2), encoding="utf-8")

    # --- 要対応リストを書き出す（手で埋めれば次回から反映される） ---
    todo = {
        w: {"meaning": "", "reading": "", "answers": [], "pos": "", "note": note}
        for w, note in
        [(w, "JMdict に候補なし") for w in no_candidates]
        + [(w, "タグで全滅") for w in dropped_all]
        if w not in refined
    }
    TODO_PATH.write_text(
        json.dumps(todo, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"出力: {out_path}  ({len(refined)}/{len(wordlist)} 語)")
    if applied:
        print(f"  手動オーバーライドを適用: {applied} 語")
    if no_candidates:
        print(f"  JMdict に候補なし ({len(no_candidates)}): "
              f"{', '.join(no_candidates[:20])}")
    if dropped_all:
        print(f"  タグで全滅 ({len(dropped_all)}): {', '.join(dropped_all[:20])}")
    if relaxed:
        print(f"  専門分野タグを許容して救済: {relaxed} 語")
    if todo:
        print(f"\n  → {TODO_PATH} に要対応 {len(todo)} 語を書き出しました。")
        print(f"     answers を埋めて {OVERRIDES_PATH.name} にコピーすると反映されます。")

    counts = [len(r["answers"]) for r in refined.values()]
    print(f"\n  許容解の数: 平均 {sum(counts)/len(counts):.1f} / "
          f"最小 {min(counts)} / 最大 {max(counts)}")
    if solo := sum(1 for c in counts if c == 1):
        print(f"  [!] 許容解が1つだけの語が {solo} 語（判定が厳しくなります）")
    print("  品詞分布: " + " ".join(
        f"{p}:{c}" for p, c in Counter(
            r["pos"] for r in refined.values()).most_common()))

    print("\n  選別例:")
    for w in ["dear", "moreover", "objective", "historical"]:
        r = refined.get(w)
        if not r:
            continue
        print(f"    {w:<12} 表示={r['meaning']}  正解={r['reading']}")
        print(f"    {'':<12} 許容={'、'.join(r['answers'])}")

    print("\nstep4 完了。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
