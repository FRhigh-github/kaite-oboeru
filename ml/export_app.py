"""学習した判定を、アプリが読む1つのファイルにする。 python ml/export_app.py

  app/pwa/src/judge.bin      アプリに入れるモデルとベクトル（CC BY-SA 4.0）
  out/meaning_testcases.json 参照実装 (judge.py) の点。app/vocab-core の verify.ts が照合する

judge.bin の並び（読む側は app/vocab-core/src/meaning.ts。変えるときは両方直す）:
  見出しの長さ u32 / 見出し JSON / f32 の列 / u16 の列 / i8 の列
"""
import json
import struct

import numpy as np
import torch

from judge import ML, Judge

j = Judge()
s = torch.load(ML / "out/06_phrases/student.pt", weights_only=True, map_location="cpu")
vocab = json.loads((ML.parent / "out/vocabulary.json").read_text("utf-8"))["words"]
vocab = [w for w in vocab if w["word"] in j.samples]  # 学習のあとに足した語は、字面の判定だけになる
f32, u16, i8 = [], [], []


def pack(x):
    """1行ごとに、いちばん大きい値が 127 になるように丸める"""
    x = x.float().numpy()
    scale = np.abs(x).max(1, keepdims=True) / 127
    return np.round(x / np.maximum(scale, 1e-12)).astype(np.int8), scale.astype(np.float32)


def matrix(x):
    q, scale = pack(x)
    f32.append(scale.ravel()); i8.append(q.ravel())


m = s["model"]
f32.append(m["pos"].float().numpy().ravel())
matrix(m["char.weight"][1:])
layers = 1 + max(int(k.split(".")[2]) for k in m if k.startswith("body.layers."))
for n in range(layers):
    p = f"body.layers.{n}."
    for k in ("norm1", "norm2"):
        f32 += [m[f"{p}{k}.{x}"].float().numpy() for x in ("weight", "bias")]
    for k in ("self_attn.in_proj_", "self_attn.out_proj.", "linear1.", "linear2."):
        matrix(m[p + k + "weight"]); f32.append(m[p + k + "bias"].float().numpy())
matrix(m["out.weight"][-j.size:]); f32.append(m["out.bias"][-j.size:].float().numpy())
f32 += [s["net"][k].numpy().ravel() for k in ("0.weight", "0.bias", "2.weight", "2.bias")]

# ベクトルの表: 辞書（読みの順） → 見本にだけ出てくるもの → 単語 → 単語の意味
kanas = list(j.by_kana)
table = [j.vec[i] for k in kanas for i in j.by_kana[k]]
row = {v.numpy().tobytes(): i for i, v in enumerate(table)}
counts = []
for w in vocab:
    vec, lab = j.shown(w["word"])
    for y in (1, 0):
        side = vec[lab == y]
        counts.append(len(side))
        for v in side:
            key = v.numpy().tobytes()
            if key not in row:
                row[key] = len(table); table.append(v)
            u16.append(row[key])
assert len(table) < 65536
shown_only = len(table)
ids = [j.row[w["word"]] for w in vocab]
table += [*j.word[ids], *j.meaning[ids]]
i8.append(pack(torch.stack(table))[0].ravel())

f32, i8 = np.concatenate(f32).astype("<f4"), np.concatenate(i8)
u16 = np.array(u16 + [0] * (len(u16) % 2), "<u2")
head = {"chars": "".join(s["chars"]), "size": j.size, "layers": layers, "words": [w["word"] for w in vocab], "shown": counts,
        "kana": ",".join(kanas), "kanaRows": [len(j.by_kana[k]) for k in kanas], "vectors": shown_only,
        "f32": len(f32), "u16": len(u16)}
head = json.dumps(head, ensure_ascii=False, separators=(",", ":")).encode()
head += b" " * (-len(head) % 4)
out = ML.parent / "app/pwa/src/judge.bin"
out.write_bytes(struct.pack("<I", len(head)) + head + f32.tobytes() + u16.tobytes() + i8.tobytes())

# 照合用。調整用と最終確認の問題に、長い答え・辞書に無い答えも混ざっている
in_app = {w["word"] for w in vocab}
cases = [(word, kana) for f in ("dev_words.txt", "final_words.txt") for line in (ML / f).read_text("utf-8").splitlines()
         if line and line[0] != "#" for word, *sides in [line.split("|")] if word in in_app
         for side in sides for kana in [x.split(":")[-1] for x in side.split(",")] if kana]
cases += [("dear", "あ"), ("dear", "ーーー"), ("dear", "とてもながくてにじゅうよんもじをこえてしまうようなこたえをかく")]
(ML.parent / "out/meaning_testcases.json").write_text(
    json.dumps([[w, k, round(j.score(w, k), 4)] for w, k in cases], ensure_ascii=False), "utf-8")
print(f"judge.bin {out.stat().st_size / 1e6:.1f} MB  ベクトル {len(table):,}  照合 {len(cases)} 件")
