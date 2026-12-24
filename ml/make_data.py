"""JMdict から「漢字・読み・英語」の組を作る。  実行: py make_data.py

出力: ml/data/pairs.jsonl.gz   1行 = {"k": 反対する, "r": はんたいする, "e": [英語...], "f": よく使う語か}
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


def main() -> None:
    OUT.mkdir(exist_ok=True)
    seen: dict[tuple[str, str], dict] = {}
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

    with gzip.open(OUT / "pairs.jsonl.gz", "wt", encoding="utf-8") as f:
        for row in seen.values():
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    vocab = json.loads((ROOT / "out/vocabulary.json").read_text("utf-8"))["words"]
    (OUT / "words.json").write_text(json.dumps(
        [{k: w[k] for k in ("word", "meaning", "answers", "near")} for w in vocab],
        ensure_ascii=False), encoding="utf-8")
    print(f"組: {len(seen):,}  よく使う語: {sum(r['f'] for r in seen.values()):,}  英単語: {len(vocab):,}")


if __name__ == "__main__":
    main()
