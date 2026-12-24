import Foundation

// 出題スケジューラ。
//
// **これは `pipeline/scheduler.py` の移植です。挙動を一致させること。**
// `out/scheduler_testcases.json` で照合できます（`verify.ps1` を実行）。
//
// Python と同一の出力を得るための約束事:
//   - 言語標準の乱数は実装が違うので使わず、SplitMix64 を自前で持つ
//   - exp/pow は処理系で最終桁がずれうるため、抽選の重みは整数に量子化する
//   - Python の round() は偶数丸めなので `.rounded(.toNearestOrEven)` を使う
//     （Swift の既定 `.rounded()` は四捨五入なので結果がずれる）
//   - Dictionary の反復順は不定なので、候補は必ず word_id 順に並べる

// MARK: - 決定的乱数 (SplitMix64)

/// Python 側 `Rng` と同一の系列を返すことが要件。
public struct Rng {
    private var state: UInt64

    public init(seed: UInt64) {
        self.state = seed
    }

    public mutating func nextU64() -> UInt64 {
        state = state &+ 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }

    /// 0 以上 n 未満の一様乱数。剰余バイアスを除去してある。
    public mutating func below(_ n: Int) -> Int {
        if n <= 1 { return 0 }
        let bound = UInt64(n)
        // 2^64 mod n。UInt64 では 0 &- bound が 2^64 - bound になる。
        let threshold = (0 &- bound) % bound
        while true {
            let r = nextU64()
            if r >= threshold {
                return Int(r % bound)
            }
        }
    }

    /// Fisher-Yates。Python 側と同一の並びになること。
    public mutating func shuffled<T>(_ items: [T]) -> [T] {
        var out = items
        guard out.count > 1 else { return out }
        for i in stride(from: out.count - 1, to: 0, by: -1) {
            let j = below(i + 1)
            out.swapAt(i, j)
        }
        return out
    }
}

// MARK: - FSRS

/// 3値判定 + 自己申告から導かれる評点。
public enum Grade: Int, Sendable, Codable {
    case again = 1   // 不正解
    case hard = 2    // 「惜しい」を自己申告で正解にした
    case good = 3    // 正解
    case easy = 4    // 即答で正解

    /// 判定結果と自己申告から評点を決める。
    public static func from(judgement: Judgement,
                            selfReportedCorrect: Bool = false,
                            answeredQuickly: Bool = false) -> Grade {
        switch judgement {
        case .correct:
            return answeredQuickly ? .easy : .good
        case .unsure:
            return selfReportedCorrect ? .hard : .again
        case .wrong:
            return .again
        }
    }
}

public enum FSRS {
    /// FSRS-4.5 の既定パラメータ。
    /// 将来ユーザーの学習ログから最適化する余地があるが、既定値でも十分機能する。
    public static let w: [Double] = [
        0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.0310,
        1.6474, 0.1367, 1.0461, 2.1072, 0.0793, 0.3246, 1.5870, 0.2272, 2.8755,
    ]

    static let decay = -0.5
    static let factor = 19.0 / 81.0
    static let minDifficulty = 1.0
    static let maxDifficulty = 10.0
    static let minStability = 0.01

    /// 目標とする想起率。次回出題間隔の算出に使う。
    public static let requestRetention = 0.9

    static func initialStability(_ grade: Grade) -> Double {
        max(w[grade.rawValue - 1], minStability)
    }

    static func initialDifficulty(_ grade: Grade) -> Double {
        clampDifficulty(w[4] - exp(w[5] * Double(grade.rawValue - 1)) + 1.0)
    }

    static func clampDifficulty(_ d: Double) -> Double {
        min(max(d, minDifficulty), maxDifficulty)
    }

    /// 経過日数後にまだ思い出せる確率 (0..1)。
    public static func retrievability(stability: Double,
                                      elapsedDays: Double) -> Double {
        if stability <= 0 { return 0.0 }
        if elapsedDays <= 0 { return 1.0 }
        return pow(1.0 + factor * elapsedDays / stability, decay)
    }

    /// 想起率が requestRetention まで下がるまでの日数。
    public static func nextInterval(
        stability: Double,
        requestRetention: Double = FSRS.requestRetention
    ) -> Int {
        if stability <= 0 { return 1 }
        let days = (stability / factor) * (pow(requestRetention, 1.0 / decay) - 1.0)
        return max(1, Int(days.rounded(.toNearestOrEven)))
    }

    static func nextDifficulty(_ difficulty: Double, _ grade: Grade) -> Double {
        // 評点に応じて増減させたあと、初期難易度へ向けて平均回帰させる。
        // 回帰を入れないと難易度が際限なく振り切れる。
        let d = difficulty - w[6] * Double(grade.rawValue - 3)
        return clampDifficulty(w[7] * initialDifficulty(.easy) + (1.0 - w[7]) * d)
    }

    static func stabilityAfterSuccess(stability: Double, difficulty: Double,
                                      r: Double, grade: Grade) -> Double {
        let hardPenalty = grade == .hard ? w[15] : 1.0
        let easyBonus = grade == .easy ? w[16] : 1.0
        let growth = exp(w[8])
            * (11.0 - difficulty)
            * pow(stability, -w[9])
            * (exp(w[10] * (1.0 - r)) - 1.0)
            * hardPenalty
            * easyBonus
        return max(stability * (1.0 + growth), minStability)
    }

    static func stabilityAfterLapse(stability: Double, difficulty: Double,
                                    r: Double) -> Double {
        let s = w[11]
            * pow(difficulty, -w[12])
            * (pow(stability + 1.0, w[13]) - 1.0)
            * exp(w[14] * (1.0 - r))
        // 失敗で安定度が上がることはない
        return max(min(s, stability), minStability)
    }
}

// MARK: - カードの状態

/// 1語ぶんの学習状態。アプリではこれをローカル DB に永続化する。
public struct CardState: Codable, Hashable, Sendable {
    public let wordID: Int
    public var stability: Double
    public var difficulty: Double
    public var reps: Int
    public var lapses: Int
    public var lastReviewDay: Int    // -1 = 未学習
    public var dueDay: Int

    public init(wordID: Int, stability: Double = 0, difficulty: Double = 0,
                reps: Int = 0, lapses: Int = 0,
                lastReviewDay: Int = -1, dueDay: Int = 0) {
        self.wordID = wordID
        self.stability = stability
        self.difficulty = difficulty
        self.reps = reps
        self.lapses = lapses
        self.lastReviewDay = lastReviewDay
        self.dueDay = dueDay
    }

    public var isNew: Bool { reps == 0 }

    public func retrievability(on day: Int) -> Double {
        guard !isNew else { return 0.0 }
        return FSRS.retrievability(stability: stability,
                                   elapsedDays: Double(day - lastReviewDay))
    }

    /// 1回の解答を反映した新しい状態を返す。
    public func reviewed(grade: Grade, day: Int) -> CardState {
        let newStability: Double
        let newDifficulty: Double
        let newLapses: Int

        if isNew {
            newStability = FSRS.initialStability(grade)
            newDifficulty = FSRS.initialDifficulty(grade)
            newLapses = grade == .again ? 1 : 0
        } else {
            let r = retrievability(on: day)
            newDifficulty = FSRS.nextDifficulty(difficulty, grade)
            if grade == .again {
                newStability = FSRS.stabilityAfterLapse(
                    stability: stability, difficulty: newDifficulty, r: r)
                newLapses = lapses + 1
            } else {
                newStability = FSRS.stabilityAfterSuccess(
                    stability: stability, difficulty: newDifficulty,
                    r: r, grade: grade)
                newLapses = lapses
            }
        }

        return CardState(
            wordID: wordID,
            stability: newStability,
            difficulty: newDifficulty,
            reps: reps + 1,
            lapses: newLapses,
            lastReviewDay: day,
            dueDay: day + FSRS.nextInterval(stability: newStability)
        )
    }
}

// MARK: - 出題スケジューラ

public struct SchedulerConfig: Sendable {
    /// 忘れかけの語をどれだけ優先するか。大きいほど「覚えていない語」に集中する。
    public var urgencyExponent: Double = 2.0
    /// 直近この件数に出た語は候補から外す（連続出題の防止）
    public var cooldownWindow: Int = 12
    /// 直近この件数の語と綴りが似ていたら外す（干渉の防止）
    public var interferenceWindow: Int = 6
    public var interferenceDistance: Int = 2
    /// この回数以上間違えた語は「リーチ」とみなす
    public var leechThreshold: Int = 8
    /// リーチ語の重み倍率。1未満にして出題過多による消耗を防ぐ
    public var leechWeight: Double = 0.5
    /// 1日に新規投入する語数の上限
    public var newPerDay: Int = 20
    /// 復習待ちがこの数を下回ったら新規語を投入する
    public var dueTarget: Int = 10

    public init() {}
}

/// スケジューラが必要とする最小限の語情報。
public struct SchedulerWord: Sendable {
    public let wordID: Int
    public let word: String       // 英単語（干渉判定に使う）
    public let reading: String    // 代表の読み（干渉判定に使う）
    public let difficulty: Int    // 1..5。初回投入順の決定に使う

    public init(wordID: Int, word: String, reading: String, difficulty: Int) {
        self.wordID = wordID
        self.word = word
        self.reading = reading
        self.difficulty = difficulty
    }
}

/// 出題順を決める。
///
/// 設計の要点は「スコア順に並べて上から出さない」こと。
/// 並べてしまうと順番が固定され、ユーザーは意味ではなく順番を覚えてしまう。
/// 毎回重み付き抽選を行うことで、同じ並びが二度と再現されないようにしている。
public final class Scheduler {

    /// 重みを整数に量子化する分解能。
    /// 浮動小数の最終桁のずれで抽選結果が変わるのを防ぐため。
    static let weightScale = 1_000_000.0

    public let config: SchedulerConfig
    private let words: [Int: SchedulerWord]
    private var rng: Rng
    private var newQueue: [Int]
    private var recent: [Int] = []

    public init(words: [SchedulerWord], seed: UInt64,
                config: SchedulerConfig = SchedulerConfig()) {
        self.config = config
        self.words = Dictionary(uniqueKeysWithValues: words.map { ($0.wordID, $0) })
        self.rng = Rng(seed: seed)
        self.newQueue = []

        // 新規語の投入順。辞書順や頻度順のままだと全ユーザーが同じ順序に
        // なるので、易しい順を保ちつつシード付きで揺らす。
        let sorted = words.sorted {
            $0.difficulty != $1.difficulty
                ? $0.difficulty < $1.difficulty
                : $0.wordID < $1.wordID
        }
        self.newQueue = jitter(sorted).map(\.wordID)
    }

    /// 難易度の並びは保ちつつ、同難易度のなかだけシャッフルする。
    private func jitter(_ words: [SchedulerWord]) -> [SchedulerWord] {
        var out: [SchedulerWord] = []
        var bucket: [SchedulerWord] = []
        var current: Int? = nil
        for w in words {
            if w.difficulty != current {
                out.append(contentsOf: rng.shuffled(bucket))
                bucket = []
                current = w.difficulty
            }
            bucket.append(w)
        }
        out.append(contentsOf: rng.shuffled(bucket))
        return out
    }

    // MARK: 重み

    /// 忘れかけているほど大きい重みを返す。
    public func weight(_ state: CardState, day: Int) -> Double {
        let r = state.retrievability(on: day)
        var w = pow(max(1.0 - r, 0.0), config.urgencyExponent)
        if state.lapses >= config.leechThreshold {
            w *= config.leechWeight
        }
        return w
    }

    /// 浮動小数の誤差で抽選結果がぶれないよう整数化する。
    private func quantized(_ weights: [Double]) -> [Int] {
        weights.map { max(1, Int(($0 * Scheduler.weightScale).rounded(.toNearestOrEven))) }
    }

    // MARK: 候補の絞り込み

    /// 直近 windowSize 件に出た語と紛らわしいか。
    private func interferes(_ wordID: Int, windowSize: Int) -> Bool {
        guard windowSize > 0, let cand = words[wordID] else { return false }
        for prevID in recent.suffix(windowSize) {
            guard let prev = words[prevID] else { continue }
            if prev.reading == cand.reading { return true }
            if editDistance(prev.word, cand.word) <= config.interferenceDistance {
                return true
            }
        }
        return false
    }

    /// 出題対象になりうる語。段階的に条件を緩める。
    ///
    /// 候補は必ず wordID 順に並べる。抽選は候補の並び順に依存するため、
    /// Dictionary の反復順（Swift では不定）に任せると Python 版と結果がずれる。
    private func candidates(_ states: [Int: CardState], day: Int) -> [Int] {
        var due = states.filter { !$0.value.isNew && $0.value.dueDay <= day }
            .keys.sorted()
        if due.isEmpty {
            // 期限前でも、最も忘れかけているものから出す
            due = states.filter { !$0.value.isNew }.keys.sorted()
        }
        if due.isEmpty { return [] }

        let cooldown = Set(recent.suffix(config.cooldownWindow))

        // 候補が尽きたら段階的に緩める。干渉判定は一気に捨てず
        // ウィンドウを狭めていき、「直前の語と紛らわしい」だけは最後まで守る。
        for window in [config.interferenceWindow, 2, 1, 0] {
            let pool = due.filter {
                !cooldown.contains($0) && !interferes($0, windowSize: window)
            }
            if !pool.isEmpty { return pool }
        }
        // クールダウンも捨てる（プールが極端に小さい場合）
        for window in [1, 0] {
            let pool = due.filter { !interferes($0, windowSize: window) }
            if !pool.isEmpty { return pool }
        }
        return due
    }

    // MARK: 出題

    /// 次に出題する語の id を返す。出せるものが無ければ nil。
    public func nextWord(states: [Int: CardState], day: Int,
                         introducedToday: Int) -> Int? {
        let dueCount = states.values.filter { !$0.isNew && $0.dueDay <= day }.count

        // 復習待ちが少なければ新規語を投入する
        if dueCount < config.dueTarget,
           introducedToday < config.newPerDay,
           !newQueue.isEmpty {
            let wordID = newQueue.removeFirst()
            remember(wordID)
            return wordID
        }

        let pool = candidates(states, day: day)
        if pool.isEmpty {
            if !newQueue.isEmpty && introducedToday < config.newPerDay {
                let wordID = newQueue.removeFirst()
                remember(wordID)
                return wordID
            }
            return nil
        }

        let weights = quantized(pool.map { weight(states[$0]!, day: day) })
        let total = weights.reduce(0, +)
        let r = rng.below(total)
        var acc = 0
        for (wordID, w) in zip(pool, weights) {
            acc += w
            if r < acc {
                remember(wordID)
                return wordID
            }
        }
        // 到達しないはずだが安全のため
        remember(pool[pool.count - 1])
        return pool[pool.count - 1]
    }

    private func remember(_ wordID: Int) {
        recent.append(wordID)
        let keep = max(config.cooldownWindow, config.interferenceWindow)
        if recent.count > keep * 2 {
            recent = Array(recent.suffix(keep))
        }
    }

    public func isLeech(_ state: CardState) -> Bool {
        state.lapses >= config.leechThreshold
    }
}

// MARK: - 部品

func editDistance(_ a: String, _ b: String) -> Int {
    if a == b { return 0 }
    let x = Array(a.unicodeScalars)
    let y = Array(b.unicodeScalars)
    let (long, short) = x.count >= y.count ? (x, y) : (y, x)
    if short.isEmpty { return long.count }

    var previous = Array(0...short.count)
    var current = [Int](repeating: 0, count: short.count + 1)
    for (i, lhs) in long.enumerated() {
        current[0] = i + 1
        for (j, rhs) in short.enumerated() {
            current[j + 1] = min(previous[j + 1] + 1,
                                 current[j] + 1,
                                 previous[j] + (lhs == rhs ? 0 : 1))
        }
        swap(&previous, &current)
    }
    return previous[short.count]
}
