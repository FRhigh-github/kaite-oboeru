import Foundation
import VocabKit

// Python 参照実装 (pipeline/normalizer.py) の出力と Swift 実装を突き合わせる
// 差分テスト。「正解はどれか」を人が書く必要がないので、手書きテストより
// 広いカバレッジが得られる。
//
// 両者がずれると「合っているのにバツ」が発生するため、
// Swift 側を変更したら必ずこれを通すこと。
//
//   swift run VerifyNormalizer [path/to/normalization_testcases.json]

struct NormalizeCase: Decodable {
    let input: String
    let normalized: String
    let keys: [String]
}

struct JudgeCase: Decodable {
    let input: String
    let answers: [String]
    let expected: String
}

struct Vectors: Decodable {
    let normalize: [NormalizeCase]
    let judge: [JudgeCase]
}

let defaultPath = "../../out/normalization_testcases.json"
let path = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : defaultPath
let url = URL(fileURLWithPath: path)

guard let data = try? Data(contentsOf: url) else {
    FileHandle.standardError.write(Data("""
        テストベクタを読めません: \(url.path)
        先に `py pipeline/step5_export.py` を実行してください。

        """.utf8))
    exit(2)
}

let vectors: Vectors
do {
    vectors = try JSONDecoder().decode(Vectors.self, from: data)
} catch {
    FileHandle.standardError.write(Data("JSON の解析に失敗: \(error)\n".utf8))
    exit(2)
}

print("Python 参照実装との差分テスト")
print("  \(url.path)\n")

var failures = 0

// MARK: - normalize / variants

var normalizeMismatches = 0
var keysMismatches = 0

for testCase in vectors.normalize {
    let actual = Normalizer.normalize(testCase.input)
    if actual != testCase.normalized {
        if normalizeMismatches < 10 {
            print("[FAIL] normalize(\(testCase.input))")
            print("       期待 : \(testCase.normalized)")
            print("       実際 : \(actual)")
        }
        normalizeMismatches += 1
    }
    let actualKeys = Normalizer.variants(testCase.input)
    if actualKeys != Set(testCase.keys) {
        if keysMismatches < 10 {
            print("[FAIL] variants(\(testCase.input))")
            print("       期待 : \(testCase.keys.sorted())")
            print("       実際 : \(actualKeys.sorted())")
        }
        keysMismatches += 1
    }
}
failures += normalizeMismatches + keysMismatches

let normalizeOK = vectors.normalize.count - normalizeMismatches
let keysOK = vectors.normalize.count - keysMismatches
print("normalize : \(normalizeOK)/\(vectors.normalize.count) 一致")
print("variants  : \(keysOK)/\(vectors.normalize.count) 一致")

// MARK: - judge

var judgeMismatches = 0
var byOutcome: [String: Int] = [:]

for testCase in vectors.judge {
    let actual = Normalizer.judge(testCase.input, answers: testCase.answers)
    byOutcome[testCase.expected, default: 0] += 1
    if actual.rawValue != testCase.expected {
        if judgeMismatches < 10 {
            print("[FAIL] judge(\(testCase.input), \(testCase.answers))")
            print("       期待 : \(testCase.expected)")
            print("       実際 : \(actual.rawValue)")
        }
        judgeMismatches += 1
    }
}
failures += judgeMismatches

let judgeOK = vectors.judge.count - judgeMismatches
print("judge     : \(judgeOK)/\(vectors.judge.count) 一致"
      + "  (内訳 " + byOutcome.sorted { $0.key < $1.key }
        .map { "\($0.key):\($0.value)" }.joined(separator: " ") + ")")

print("")
if failures == 0 {
    let total = vectors.normalize.count * 2 + vectors.judge.count
    print("✅ 全 \(total) 件が Python 参照実装と一致しました。")
    exit(0)
} else {
    print("❌ \(failures) 件の不一致があります。")
    exit(1)
}
