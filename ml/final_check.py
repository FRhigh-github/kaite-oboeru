"""最終確認。 py ml/final_check.py   結果は ml/out/final.json（もう有れば測り直さず、それを表示する）"""
import json
import sys
from pathlib import Path

ML = Path(__file__).parent
sys.path[:0] = [str(ML), str(ML.parent / "pipeline")]
from judge import LINE_CORRECT, LINE_UNSURE, Judge  # noqa: E402
from normalizer import judge as rule  # noqa: E402

OUT = ML / "out/final.json"
RANK = {"wrong": 0, "unsure": 1, "correct": 2}

if not OUT.exists():
    model = Judge()
    data = {w["word"]: w for w in json.loads((ML / "data/words.json").read_text("utf-8"))}
    rows = []
    for line in (ML / "final_words.txt").read_text("utf-8").splitlines():
        if line.startswith("#"):
            continue
        word, *sides = line.split("|")
        for y, side in zip((1, 0), sides):
            for kana in side.split(","):
                now = rule(kana, data[word]["answers"], data[word]["near"])
                x = model.score(word, kana)
                ai = "correct" if x >= LINE_CORRECT else "unsure" if x >= LINE_UNSURE else "wrong"
                rows.append([word, kana, y, now, round(x, 2), ai, max(now, ai, key=RANK.get)])
    OUT.write_text(json.dumps(rows, ensure_ascii=False), "utf-8")

rows = json.loads(OUT.read_text("utf-8"))


def show(name, rs, col):
    n = len(rs)
    c = [sum(r[col] == k for r in rs) for k in ("correct", "unsure", "wrong")]
    print(f"  {name:12s} {n:4d}問   ○ {c[0]:3d} ({c[0] / n:5.1%})   惜しい {c[1]:3d} ({c[1] / n:5.1%})   ✕ {c[2]:3d} ({c[2] / n:5.1%})")


good, bad = [r for r in rows if r[2]], [r for r in rows if not r[2]]
unlisted = [r for r in good if r[3] != "correct"]
for col, title in ((3, "今のアプリ"), (5, "モデルだけ"), (6, "合わせたとき")):
    print(title)
    show("正しい答え", good, col); show("うち登録に無い", unlisted, col); show("まちがい", bad, col)
for title, rs in (("まちがいなのに ○", [r for r in bad if r[6] == "correct"]), ("まちがいで 惜しい", [r for r in bad if r[6] == "unsure"]),
                  ("正しいのに ✕", [r for r in good if r[6] == "wrong"]), ("正しいが 惜しい", [r for r in good if r[6] == "unsure"])):
    print(title, len(rs), [f"{r[0]}→{r[1]} {r[4]}{'' if r[3] == 'wrong' else '(今:' + r[3] + ')'}" for r in rs])
