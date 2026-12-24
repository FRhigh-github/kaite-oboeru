"""ひらがなの答えを、意味のベクトルで判定する。アプリに移すときの参照実装。

  from judge import Judge;  Judge("out/06_phrases/student.pt").score("borrow", "かりる")

1. 読みをベクトルにする。よく使う語は辞書（漢字の候補を全部）、無ければ生徒モデル
2. 単語ごとの「正解の見本」「まちがいの見本」との近さから、7つの数字を作る
3. 小さな判定式で1つの点にまとめる。漢字の候補が複数あれば、いちばん高い点を使う
"""

import json
from collections import defaultdict
from pathlib import Path

import torch
import torch.nn as nn
import torch.nn.functional as F

ML = Path(__file__).parent
MAXLEN = 24
# 線は調整用の問題で決めた。新しいテスト問題を見てから動かさないこと
LINE_CORRECT, LINE_UNSURE = 1.0, -0.3


class Student(nn.Module):
    def __init__(self, chars: int, dim: int, width=256, layers=4, heads=4):
        super().__init__()
        self.char = nn.Embedding(chars + 1, width, padding_idx=0)
        self.pos = nn.Parameter(torch.zeros(MAXLEN, width))
        layer = nn.TransformerEncoderLayer(width, heads, width * 4, dropout=0.1, activation="gelu",
                                           batch_first=True, norm_first=True)
        self.body = nn.TransformerEncoder(layer, layers, enable_nested_tensor=False)
        self.out = nn.Linear(width, dim)

    def forward(self, x):
        empty = x == 0
        h = self.body(self.char(x) + self.pos, src_key_padding_mask=empty)
        h = h.masked_fill(empty[..., None], 0).sum(1) / (~empty).sum(1, keepdim=True).clamp(min=1)
        return self.out(h)


class Judge:
    def __init__(self, path="out/06_phrases/student.pt"):
        s = torch.load(ML / path, weights_only=True, map_location="cpu")
        self.size, self.char_id = s["size"], {c: i + 1 for i, c in enumerate(s["chars"])}
        self.student = Student(len(s["chars"]), s["dim"]).eval()
        self.student.load_state_dict({k: v.float() for k, v in s["model"].items()})
        self.net = nn.Sequential(nn.Linear(7, 32), nn.GELU(), nn.Linear(32, 1))
        self.net.load_state_dict(s["net"])
        self.row = {w: i for i, w in enumerate(s["names"])}
        self.word, self.meaning = (F.normalize(s[k].float(), dim=-1) for k in ("word_vec", "meaning_vec"))
        # 言い回しの辞書は点が上がらなかったので使わない。よく使う語だけ
        keep = [i for i, d in enumerate(s["dict"]) if d[2] == "よく使う"]
        self.vec = F.normalize(s["dict_vec"][keep].float(), dim=-1)
        self.by_kana, self.by_kanji = defaultdict(list), {}
        for n, i in enumerate(keep):
            kanji, kana, _ = s["dict"][i]
            self.by_kana[kana].append(n)
            self.by_kanji.setdefault(kanji, n)
        self.samples, self.cache = s["samples"], {}
        self.written = {(v, k): r for v, k, r, _ in s["written"]}
        self.registered = {w["word"]: w["answers"] for w in json.loads((ML / "data/words.json").read_text("utf-8"))}

    @torch.no_grad()
    def think(self, kana: str):
        x = torch.zeros(1, MAXLEN, dtype=torch.long)
        for i, c in enumerate(kana[:MAXLEN]):
            x[0, i] = self.char_id.get(c, 0)
        return F.normalize(self.student(x)[:, -self.size:], dim=-1)

    def vectors(self, kana: str):
        hit = self.by_kana.get(kana)
        return self.vec[hit] if hit else self.think(kana)

    def shown(self, word: str):
        """その単語の見本。(ベクトル, 正解なら1)"""
        if word not in self.cache:
            e, m, vec, lab = self.word[self.row[word]], self.meaning[self.row[word]], [], []
            for kana in self.registered.get(word, []):
                h = self.vectors(kana)
                vec.append(h[torch.maximum(h @ e, h @ m).argmax()]); lab.append(1)
            for kanji, _, y in self.samples[word]:
                if not kanji:
                    continue  # 登録済みの答え。上で入れた
                if kanji in self.by_kanji:
                    vec.append(self.vec[self.by_kanji[kanji]])
                else:
                    vec.append(self.think(self.written[word, kanji])[0])
                lab.append(y)
            self.cache[word] = torch.stack(vec), torch.tensor(lab)
        return self.cache[word]

    @torch.no_grad()
    def score(self, word: str, kana: str) -> float:
        v, (shown, lab), i = self.vectors(kana), self.shown(word), self.row[word]
        sim = v @ shown.T

        def side(y):
            x = sim[:, lab == y]
            if x.shape[1] == 0:
                return torch.zeros(len(v)), torch.zeros(len(v))
            x = x.sort(1, descending=True).values
            return x[:, 0], x[:, :3].mean(1)
        (p1, p3), (n1, n3) = side(1), side(0)
        vote = (torch.softmax(sim / .05, 1) * (2. * lab - 1)).sum(1)
        f = torch.stack([v @ self.word[i], v @ self.meaning[i], p1, n1, p3, n3, vote], 1)
        return self.net(f).max().item()

    def judge(self, word: str, kana: str) -> str:
        x = self.score(word, kana)
        return "correct" if x >= LINE_CORRECT else "unsure" if x >= LINE_UNSURE else "wrong"
