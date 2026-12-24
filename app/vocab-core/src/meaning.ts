// ひらがなの答えを、意味の近さで判定する。
//
// **これは ml/judge.py の移植です。** out/meaning_testcases.json で照合できます（npm run verify）。
// モデルとベクトルは ml/export_app.py が書き出す judge.bin に入っています。

import type { Judgement } from "./normalizer.ts";

// 線は ml/judge.py と同じ値にすること
const LINE_CORRECT = 1.0;
const LINE_UNSURE = -0.3;

const MAX_LENGTH = 24;
const WIDTH = 256;
const HEADS = 4;
const HIDDEN = WIDTH * 4;

interface Header {
  chars: string;
  size: number;
  layers: number;
  words: string[];
  /** 単語ごとの見本の数。正解、まちがいの順に2つずつ */
  shown: number[];
  kana: string;
  /** 読みごとの漢字の候補の数 */
  kanaRows: number[];
  vectors: number;
  f32: number;
  u16: number;
}

interface Dense {
  weight: Float32Array;
  bias: Float32Array;
}
interface Layer {
  norm1: Dense;
  norm2: Dense;
  qkv: Dense;
  project: Dense;
  expand: Dense;
  shrink: Dense;
}

export class MeaningJudge {
  private readonly size: number;
  private readonly charIds = new Map<string, number>();
  private readonly position: Float32Array;
  private readonly chars: Float32Array;
  private readonly layers: Layer[] = [];
  private readonly out: Dense;
  private readonly net1: Dense;
  private readonly net2: Dense;
  /** 読み → [最初の行, 行数] */
  private readonly kana = new Map<string, [number, number]>();
  /** 単語 → 見本の行。先頭の `right` 個が正解 */
  private readonly words = new Map<string, { row: number; shown: Uint16Array; right: number }>();
  private readonly table: Int8Array;
  private readonly vectors: number;

  constructor(file: ArrayBuffer) {
    const headLength = new DataView(file).getUint32(0, true);
    const head = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 4, headLength))) as Header;
    let at = 4 + headLength;
    const f32 = new Float32Array(file, at, head.f32);
    at += head.f32 * 4;
    const u16 = new Uint16Array(file, at, head.u16);
    at += head.u16 * 2;
    const i8 = new Int8Array(file, at);

    let f = 0;
    let q = 0;
    const floats = (n: number) => f32.subarray(f, (f += n));
    const matrix = (rows: number, columns: number) => {
      const scale = floats(rows);
      const m = new Float32Array(rows * columns);
      for (let i = 0; i < m.length; i++) m[i] = i8[q + i] * scale[(i / columns) | 0];
      q += m.length;
      return m;
    };
    const dense = (rows: number, columns: number): Dense => ({
      weight: matrix(rows, columns),
      bias: floats(rows),
    });
    const norm = (): Dense => ({ weight: floats(WIDTH), bias: floats(WIDTH) });

    this.size = head.size;
    this.position = floats(MAX_LENGTH * WIDTH);
    Array.from(head.chars).forEach((c, i) => this.charIds.set(c, i));
    this.chars = matrix(this.charIds.size, WIDTH);
    for (let i = 0; i < head.layers; i++) {
      this.layers.push({
        norm1: norm(),
        norm2: norm(),
        qkv: dense(WIDTH * 3, WIDTH),
        project: dense(WIDTH, WIDTH),
        expand: dense(HIDDEN, WIDTH),
        shrink: dense(WIDTH, HIDDEN),
      });
    }
    this.out = dense(this.size, WIDTH);
    this.net1 = { weight: floats(32 * 7), bias: floats(32) };
    this.net2 = { weight: floats(32), bias: floats(1) };
    this.table = i8.subarray(q);
    this.vectors = head.vectors;

    let row = 0;
    head.kana.split(",").forEach((k, i) => {
      this.kana.set(k, [row, head.kanaRows[i]]);
      row += head.kanaRows[i];
    });
    let s = 0;
    head.words.forEach((w, i) => {
      const right = head.shown[i * 2];
      const shown = u16.subarray(s, (s += right + head.shown[i * 2 + 1]));
      this.words.set(w, { row: i, shown, right });
    });
  }

  judge(word: string, kana: string): Judgement {
    const x = this.score(word, kana);
    return x >= LINE_CORRECT ? "correct" : x >= LINE_UNSURE ? "unsure" : "wrong";
  }

  /** 高いほど正解らしい。知らない単語や、読める文字が無いときは -Infinity。 */
  score(word: string, kana: string): number {
    const known = this.words.get(word);
    if (!known) return -Infinity;
    const hit = this.kana.get(kana);
    let best = -Infinity;
    if (hit) {
      // 同じ読みの漢字が複数あれば、いちばん合うものを使う
      for (let i = 0; i < hit[1]; i++) {
        best = Math.max(best, this.scoreOne(known, this.vector(hit[0] + i)));
      }
    } else {
      const v = this.think(kana);
      if (v) best = this.scoreOne(known, v);
    }
    return best;
  }

  private vector(row: number): Float32Array {
    return unit(Float32Array.from(this.table.subarray(row * this.size, (row + 1) * this.size)));
  }

  private scoreOne(
    word: { row: number; shown: Uint16Array; right: number },
    v: Float32Array,
  ): number {
    const near = (row: number) => {
      const start = row * this.size;
      let dot = 0;
      let length = 0;
      for (let i = 0; i < this.size; i++) {
        const x = this.table[start + i];
        dot += v[i] * x;
        length += x * x;
      }
      return dot / Math.sqrt(length);
    };
    const sims = Array.from(word.shown, near);
    const side = (x: number[]): [number, number] => {
      const top = x.sort((a, b) => b - a).slice(0, 3);
      return top.length ? [top[0], top.reduce((a, b) => a + b) / top.length] : [0, 0];
    };
    const max = Math.max(...sims);
    let total = 0;
    let vote = 0;
    sims.forEach((x, i) => {
      const e = Math.exp((x - max) / 0.05);
      total += e;
      vote += i < word.right ? e : -e;
    });
    const [right1, right3] = side(sims.slice(0, word.right));
    const [wrong1, wrong3] = side(sims.slice(word.right));
    const features = Float32Array.of(
      near(this.vectors + word.row),
      near(this.vectors + this.words.size + word.row),
      right1, wrong1, right3, wrong3, vote / total,
    );
    return apply(this.net2, apply(this.net1, features, 1).map(gelu), 1)[0];
  }

  /** 辞書に無い読みを、モデルでベクトルにする。 */
  private think(kana: string): Float32Array | null {
    const tokens: [id: number, position: number][] = [];
    Array.from(kana).slice(0, MAX_LENGTH).forEach((c, i) => {
      const id = this.charIds.get(c);
      if (id !== undefined) tokens.push([id, i]);
    });
    const n = tokens.length;
    if (n === 0) return null;

    const h = new Float32Array(n * WIDTH);
    tokens.forEach(([id, position], t) => {
      for (let i = 0; i < WIDTH; i++) {
        h[t * WIDTH + i] = this.chars[id * WIDTH + i] + this.position[position * WIDTH + i];
      }
    });
    for (const layer of this.layers) {
      add(h, apply(layer.project, attend(apply(layer.qkv, normalise(h, layer.norm1), n), n), n));
      add(h, apply(layer.shrink, apply(layer.expand, normalise(h, layer.norm2), n).map(gelu), n));
    }
    const mean = new Float32Array(WIDTH);
    for (let i = 0; i < h.length; i++) mean[i % WIDTH] += h[i] / n;
    return unit(apply(this.out, mean, 1));
  }
}

// --- 部品 ---

function add(a: Float32Array, b: Float32Array): void {
  for (let i = 0; i < a.length; i++) a[i] += b[i];
}

function unit(v: Float32Array): Float32Array {
  const length = Math.hypot(...v) || 1;
  return v.map((x) => x / length);
}

/** n 個のベクトルそれぞれに、重みを掛けてずらす。 */
function apply(layer: Dense, x: Float32Array, n: number): Float32Array {
  const { weight, bias } = layer;
  const rows = bias.length;
  const columns = weight.length / rows;
  const y = new Float32Array(n * rows);
  for (let t = 0; t < n; t++) {
    const from = t * columns;
    for (let r = 0; r < rows; r++) {
      const w = r * columns;
      let sum = bias[r];
      for (let c = 0; c < columns; c++) sum += weight[w + c] * x[from + c];
      y[t * rows + r] = sum;
    }
  }
  return y;
}

/** 文字どうしを見比べる（self-attention）。qkv は1文字につき q・k・v が並んだもの。 */
function attend(qkv: Float32Array, n: number): Float32Array {
  const y = new Float32Array(n * WIDTH);
  const width = WIDTH / HEADS;
  const row = WIDTH * 3;
  const weights = new Float64Array(n);
  for (let head = 0; head < HEADS; head++) {
    const offset = head * width;
    for (let a = 0; a < n; a++) {
      let max = -Infinity;
      for (let b = 0; b < n; b++) {
        let dot = 0;
        for (let i = 0; i < width; i++) {
          dot += qkv[a * row + offset + i] * qkv[b * row + WIDTH + offset + i];
        }
        weights[b] = dot / Math.sqrt(width);
        max = Math.max(max, weights[b]);
      }
      let total = 0;
      for (let b = 0; b < n; b++) total += weights[b] = Math.exp(weights[b] - max);
      for (let b = 0; b < n; b++) {
        const share = weights[b] / total;
        for (let i = 0; i < width; i++) {
          y[a * WIDTH + offset + i] += share * qkv[b * row + WIDTH * 2 + offset + i];
        }
      }
    }
  }
  return y;
}

function normalise(x: Float32Array, norm: Dense): Float32Array {
  const y = new Float32Array(x.length);
  for (let start = 0; start < x.length; start += WIDTH) {
    let mean = 0;
    for (let i = 0; i < WIDTH; i++) mean += x[start + i] / WIDTH;
    let variance = 0;
    for (let i = 0; i < WIDTH; i++) variance += (x[start + i] - mean) ** 2 / WIDTH;
    const deviation = Math.sqrt(variance + 1e-5);
    for (let i = 0; i < WIDTH; i++) {
      y[start + i] = ((x[start + i] - mean) / deviation) * norm.weight[i] + norm.bias[i];
    }
  }
  return y;
}

/** GELU。JavaScript に erf が無いので近似式で求める（誤差 1.5e-7 以下）。 */
function gelu(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return 0.5 * x * (1 + (x < 0 ? -erf : erf));
}
