"""JMdict から「漢字・読み・英語」の組を作る。  実行: py make_data.py

出力: ml/data/pairs.jsonl.gz   1行 = {"k": 反対する, "r": はんたいする, "e": [英語...], "f": よく使う語か}
      ml/data/conj.jsonl.gz    よく使う動詞・形容詞の活用形  認めない:みとめない、信頼できる:しんらいできる
      ml/data/words.json       アプリの英単語と、いまの正解リスト
"""

import gzip
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))
from step3_extract_glosses import (  # noqa: E402
    is_common, katakana_to_hiragana, load_jmdict_xml, normalize_gloss)

OUT = Path(__file__).parent / "data"
KANA = re.compile(r"[ぁ-ゖー]+")  # アプリのキーボードで打てる文字だけ
# 古語・廃語・卑語など、答えとして使わない語
SKIP = {"arch", "obs", "dated", "rare", "vulg", "derog", "sl"}


def forms(kanji: str, kana: str, pos: set[str]):
    """答えに書きそうな形にも広げる。反対 → 反対する、簡単 → 簡単な / 簡単に"""
    yield kanji, kana
    tails = []
    if "vs" in pos or "vs-s" in pos:
        tails.append("する")
    if "adj-na" in pos:
        tails += ["な", "に"]
    if "adj-no" in pos:
        tails.append("の")
    for t in tails:
        yield kanji + t, kana + t


GODAN = {  # 語尾: (ない・られる・させるの前, できるの形, た)
    "u": ("わ", "える", "った"), "k": ("か", "ける", "いた"), "g": ("が", "げる", "いだ"), "s": ("さ", "せる", "した"),
    "t": ("た", "てる", "った"), "n": ("な", "ねる", "んだ"), "b": ("ば", "べる", "んだ"), "m": ("ま", "める", "んだ"),
    "r": ("ら", "れる", "った")}


def conjugate(word: str, pos: set[str]):
    """(切り落とす文字数, 付ける文字) を返す。漢字と読みの両方に同じものを使う"""
    if "vs" in pos:
        yield from ((0, t) for t in ("した", "して", "しない", "している", "される", "させる", "できる", "できない"))
    if "v1" in pos:
        yield from ((1, t) for t in ("た", "て", "ない", "ている", "られる", "させる"))
    for p in pos:
        if p.startswith("v5") and p[2:] in GODAN:
            a, can, past = GODAN[p[2:]]
            te = past[:-1] + ("て" if past[-1] == "た" else "で")
            yield from ((1, t) for t in (past, te, a + "ない", te + "いる", a + "れる", a + "せる", can))
    if "adj-i" in pos and word.endswith("い"):
        yield from ((1, t) for t in ("くない", "く", "かった", "さ"))
    if "adj-na" in pos:
        yield from ((0, t) for t in ("ではない", "さ"))


def main() -> None:
    OUT.mkdir(exist_ok=True)
    seen: dict[tuple[str, str], dict] = {}
    conj: dict[tuple[str, str], None] = {}
    for entry in ET.fromstring(load_jmdict_xml()).iter("entry"):
        kebs = [k.findtext("keb") for k in entry.findall("k_ele")]
        r0 = entry.find("r_ele")
        kana = katakana_to_hiragana(r0.findtext("reb"))
        if not KANA.fullmatch(kana) or len(kana) > 24:
            continue
        pri = [p.text for e in entry for p in e if p.tag in ("ke_pri", "re_pri")]
        pos: set[str] = set()
        all_pos: set[str] = set()
        english: list[str] = []
        for sense in entry.findall("sense"):
            pos = {p.text for p in sense.findall("pos")} or pos  # 省略時は前の語義と同じ
            if SKIP & {m.text for m in sense.findall("misc")}:
                continue
            all_pos |= pos
            english += [normalize_gloss(g.text or "") for g in sense.findall("gloss")]
        english = [e for e in dict.fromkeys(english) if e][:12]
        if not english:
            continue
        kanji = kebs[0] if kebs else r0.findtext("reb")
        for k, r in forms(kanji, kana, all_pos):
            row = seen.setdefault((k, r), {"k": k, "r": r, "e": [], "f": 0})
            row["e"] = list(dict.fromkeys(row["e"] + english))[:12]
            row["f"] |= int(is_common(pri))

        if is_common(pri):
            for cut, tail in conjugate(kanji, all_pos):
                conj[kanji[:len(kanji) - cut] + tail, kana[:len(kana) - cut] + tail] = None

    for k, r in (("認めない", "みとめない"), ("信頼できる", "しんらいできる"), ("書いた", "かいた"), ("泳いで", "およいで"),
                 ("買わない", "かわない"), ("高くない", "たかくない")):
        assert (k, r) in conj or (k, r) in seen, k
    with gzip.open(OUT / "conj.jsonl.gz", "wt", encoding="utf-8") as f:
        for k, r in conj:
            if (k, r) not in seen and len(r) <= 24:
                f.write(json.dumps({"k": k, "r": r}, ensure_ascii=False) + "\n")
    with gzip.open(OUT / "pairs.jsonl.gz", "wt", encoding="utf-8") as f:
        for row in seen.values():
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    vocab = json.loads((ROOT / "out/vocabulary.json").read_text("utf-8"))["words"]
    (OUT / "words.json").write_text(json.dumps(
        [{k: w[k] for k in ("word", "meaning", "answers", "near")} for w in vocab],
        ensure_ascii=False), encoding="utf-8")
    print(f"活用形: {len(conj):,}  組: {len(seen):,}  よく使う語: {sum(r['f'] for r in seen.values()):,}  英単語: {len(vocab):,}")


if __name__ == "__main__":
    main()
