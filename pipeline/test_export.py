"""単語データ書き出しのテスト。  実行: py test_export.py"""

from step4_select import is_transliteration
from step5_export import assign_ids

# 語を足しても減らしても、既にある単語の番号は動かない
words = [{"word": w} for w in ["new", "b", "c"]]
assign_ids(words, {"a": 1, "b": 2, "c": 3})
assert {w["word"]: w["id"] for w in words} == {"new": 4, "b": 2, "c": 3}

# 英語をそのままカナ読みした語だけを弾く
for display, reading, word, expected in [
    ("トゥナイト", "とぅないと", "tonight", True),
    ("マウス", "まうす", "mouth", True),
    ("ファッション", "ふぁっしょん", "fashion", True),
    ("ビークル", "びーくる", "vehicle", True),
    ("ノイズ", "のいず", "noise", True),
    ("ＭＡＤ", "まっど", "mad", True),
    ("ネグる", "ねぐる", "neglect", True),
    ("ゴール", "ごーる", "objective", False),
    ("パーツ", "ぱーつ", "component", False),
    ("今夜", "こんや", "tonight", False),
]:
    assert is_transliteration(display, reading, word) is expected, (display, word)

print("すべて通過")
