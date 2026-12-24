import Foundation
import VocabKit

// Python 参照実装 (pipeline/scheduler.py) と同じ学習シミュレーションを
// Swift で再生し、軌跡が一致するか検証する。
//
// 出題順は乱数と浮動小数の両方に依存するため、1ステップでもずれると
// 以降が総崩れになる。逆に言えば、最後まで一致すれば移植は正しい。
//
//   swift run VerifyScheduler [out ディレクトリ]

struct SimConfig: Decodable {
    let schedulerSeed: UInt64
    let learnerSeed: UInt64
    let days: Int
    let reviewsPerDay: Int
    let probScale: Int

    private enum CodingKeys: String, CodingKey {
        case schedulerSeed = "scheduler_seed"
        case learnerSeed = "learner_seed"
        case days
        case reviewsPerDay = "reviews_per_day"
        case probScale = "prob_scale"
    }
}

struct Step: Decodable {
    let day: Int
    let wordID: Int
    let grade: Int
    let stability: Double
    let difficulty: Double
    let reps: Int
    let lapses: Int
    let dueDay: Int

    private enum CodingKeys: String, CodingKey {
        case day
        case wordID = "word_id"
        case grade, stability, difficulty, reps, lapses
        case dueDay = "due_day"
    }
}

struct Vectors: Decodable {
    let config: SimConfig
    let steps: [Step]
}

// step6_scheduler_vectors.py と同じ値
let blankOutProb = 80_000

let outDir = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "../../out"
let vocabURL = URL(fileURLWithPath: "\(outDir)/vocabulary.json")
let vectorURL = URL(fileURLWithPath: "\(outDir)/scheduler_testcases.json")

guard let vocabData = try? Data(contentsOf: vocabURL),
      let vectorData = try? Data(contentsOf: vectorURL) else {
    FileHandle.standardError.write(Data("""
        テストベクタを読めません。先に次を実行してください:
          py pipeline/step5_export.py
          py pipeline/step6_scheduler_vectors.py

        """.utf8))
    exit(2)
}

let vocabulary: Vocabulary
let vectors: Vectors
do {
    vocabulary = try JSONDecoder().decode(Vocabulary.self, from: vocabData)
    vectors = try JSONDecoder().decode(Vectors.self, from: vectorData)
} catch {
    FileHandle.standardError.write(Data("JSON の解析に失敗: \(error)\n".utf8))
    exit(2)
}

let cfg = vectors.config
print("スケジューラの差分テスト")
print("  \(vocabulary.words.count) 語 / \(cfg.days) 日 × \(cfg.reviewsPerDay) 回")
print("  期待ステップ数: \(vectors.steps.count)\n")

/// step6_scheduler_vectors.py の simulated_answer と同一。
func simulatedAnswer(r: Double, rng: inout Rng) -> Grade {
    if rng.below(cfg.probScale) < blankOutProb { return .again }
    let scaled = (r * Double(cfg.probScale)).rounded(.toNearestOrEven)
    let rq = max(0, min(cfg.probScale, Int(scaled)))
    if rng.below(cfg.probScale) < rq {
        return rq > 950_000 ? .easy : .good
    }
    return rq > 500_000 ? .hard : .again
}

let schedulerWords = vocabulary.words.map {
    SchedulerWord(wordID: $0.id, word: $0.word,
                  reading: $0.reading, difficulty: $0.difficulty)
}

let scheduler = Scheduler(words: schedulerWords, seed: cfg.schedulerSeed)
var learner = Rng(seed: cfg.learnerSeed)
var states = Dictionary(uniqueKeysWithValues:
    schedulerWords.map { ($0.wordID, CardState(wordID: $0.wordID)) })

var produced: [Step] = []
outer: for day in 0..<cfg.days {
    var introducedToday = 0
    for _ in 0..<cfg.reviewsPerDay {
        guard let wordID = scheduler.nextWord(states: states, day: day,
                                              introducedToday: introducedToday)
        else { break }
        let state = states[wordID]!
        let grade: Grade
        if state.isNew {
            introducedToday += 1
            grade = .good
        } else {
            grade = simulatedAnswer(r: state.retrievability(on: day), rng: &learner)
        }
        let updated = state.reviewed(grade: grade, day: day)
        states[wordID] = updated
        produced.append(Step(day: day, wordID: wordID, grade: grade.rawValue,
                             stability: updated.stability,
                             difficulty: updated.difficulty,
                             reps: updated.reps, lapses: updated.lapses,
                             dueDay: updated.dueDay))
        if produced.count > vectors.steps.count + 10 { break outer }
    }
}

// 浮動小数は exp/pow の最終桁が処理系でずれうるので相対誤差で比較する。
func closeEnough(_ a: Double, _ b: Double, tolerance: Double = 1e-9) -> Bool {
    if a == b { return true }
    return abs(a - b) <= tolerance * max(1.0, max(abs(a), abs(b)))
}

var mismatches = 0
var firstMismatch: String? = nil

if produced.count != vectors.steps.count {
    print("[FAIL] ステップ数が違う: 期待 \(vectors.steps.count) / 実際 \(produced.count)")
    mismatches += 1
}

for (i, (expected, actual)) in zip(vectors.steps, produced).enumerated() {
    var problems: [String] = []
    if expected.wordID != actual.wordID {
        problems.append("word_id 期待\(expected.wordID) 実際\(actual.wordID)")
    }
    if expected.grade != actual.grade {
        problems.append("grade 期待\(expected.grade) 実際\(actual.grade)")
    }
    if expected.day != actual.day {
        problems.append("day 期待\(expected.day) 実際\(actual.day)")
    }
    if expected.reps != actual.reps || expected.lapses != actual.lapses {
        problems.append("reps/lapses 期待\(expected.reps)/\(expected.lapses) "
                        + "実際\(actual.reps)/\(actual.lapses)")
    }
    if expected.dueDay != actual.dueDay {
        problems.append("due_day 期待\(expected.dueDay) 実際\(actual.dueDay)")
    }
    if !closeEnough(expected.stability, actual.stability) {
        problems.append("stability 期待\(expected.stability) 実際\(actual.stability)")
    }
    if !closeEnough(expected.difficulty, actual.difficulty) {
        problems.append("difficulty 期待\(expected.difficulty) 実際\(actual.difficulty)")
    }
    if !problems.isEmpty {
        mismatches += 1
        if firstMismatch == nil {
            firstMismatch = "ステップ \(i): " + problems.joined(separator: ", ")
        }
    }
}

if let first = firstMismatch {
    print("[FAIL] 最初の不一致 — \(first)")
    print("       出題順は前段の結果に依存するため、ここ以降は総崩れになります。")
}

let matched = min(vectors.steps.count, produced.count) - mismatches
print("一致ステップ: \(max(0, matched))/\(vectors.steps.count)")

// 浮動小数がどれだけ揃っているかも見ておく
if mismatches == 0 && !produced.isEmpty {
    var maxDiff = 0.0
    for (e, a) in zip(vectors.steps, produced) {
        maxDiff = max(maxDiff, abs(e.stability - a.stability))
        maxDiff = max(maxDiff, abs(e.difficulty - a.difficulty))
    }
    print(String(format: "浮動小数の最大差: %.3e", maxDiff))
}

print("")
if mismatches == 0 {
    print("✅ 全 \(vectors.steps.count) ステップが Python 参照実装と一致しました。")
    exit(0)
} else {
    print("❌ \(mismatches) ステップが不一致です。")
    exit(1)
}
