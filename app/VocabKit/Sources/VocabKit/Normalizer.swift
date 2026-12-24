import Foundation

/// 解答の判定結果。
///
/// `unsure` はユーザーに自己申告させるための状態。
/// ローカル判定だけで白黒つけようとすると「合っているのにバツ」が必ず起きるため、
/// 判定の最終権限をユーザーに渡す逃げ道を用意している。
/// ここで集まる「wrong と判定したがユーザーは正解と申告した」ペアが、
/// 訳語データを改善するための評価データになる。
public enum Judgement: String, Sendable, Codable {
    case correct
    case unsure
    case wrong
}

/// ひらがな解答の正規化と判定。
///
/// **これは `pipeline/normalizer.py` の移植です。挙動を一致させること。**
/// `out/normalization_testcases.json` で照合できます（`VerifyNormalizer` を実行）。
/// 両者がずれると「合っているのにバツ」が発生し、離脱に直結します。
///
/// 文字数は一貫して Unicode スカラー単位で数えます。Python の `len()` が
/// コードポイント単位であるためで、`String.count`（書記素クラスタ単位）を
/// 使うと結合文字を含む入力で結果がずれます。
public enum Normalizer {

    // MARK: - 文字集合（Python 側の正規表現と対応）

    /// `_NOISE` に対応。除去する記号・空白。
    private static let noise: Set<Unicode.Scalar> = [
        " ", "\t", "\n", "\r", "\u{000B}", "\u{000C}", "\u{3000}",
        "~", "〜", "-", "ー", "―", "–", "—", "…",
        ".", "。", "!", "！", "?", "？",
        "\"", "'", "「", "」", "『", "』",
    ]

    /// `_SPLIT` に対応。複数解答の区切り。
    private static let splitters: Set<Unicode.Scalar> = [
        "、", ",", "／", "/", ";", "；", "・", "･", "\n",
    ]

    /// `_PAREN` に対応。括弧内の注記を落とす。
    private static let openers: Set<Unicode.Scalar> = ["（", "(", "[", "［", "【"]
    private static let closers: Set<Unicode.Scalar> = ["）", ")", "]", "］", "】"]

    /// `_LEADING_PARTICLES` に対応。
    /// 末尾側は除去しない。「けんとうすること」の「と」を助詞と誤認して
    /// 語尾「すること」の除去を妨げてしまうため。
    private static let leadingParticles: Set<Unicode.Scalar> = [
        "を", "が", "は", "に", "へ", "で", "と", "も", "の",
    ]

    /// `_SUFFIXES` に対応。**順序を Python と一致させること**（上から順に試す）。
    private static let suffixes: [[Unicode.Scalar]] = [
        "ということ", "という意味", "ということば", "のこと",
        "すること", "であること", "させる", "される",
        "する", "した", "して", "しま",
        "こと", "もの",
        "な", "の", "に", "と", "だ", "です",
    ].map { Array($0.unicodeScalars) }

    // MARK: - 正規化

    /// 1つの解答文字列を比較可能な正規形にする。
    public static func normalize(_ text: String) -> String {
        // NFKC: 全角/半角・異体字をそろえる
        var scalars = Array(
            text.precomposedStringWithCompatibilityMapping.unicodeScalars)

        scalars = removeParenthesised(scalars)
        scalars = scalars.filter { !noise.contains($0) }
        scalars = Array(String(String.UnicodeScalarView(scalars))
            .lowercased().unicodeScalars)
        scalars = scalars.map(katakanaToHiragana)
        scalars = stripLeadingParticles(scalars)
        scalars = stripSuffix(scalars)

        return String(String.UnicodeScalarView(scalars))
    }

    /// 1つの解答が含む全ての比較キー（複数解答の分割を含む）。
    public static func variants(_ text: String) -> Set<String> {
        var keys = Set<String>()

        var current: [Unicode.Scalar] = []
        var parts: [[Unicode.Scalar]] = []
        for scalar in text.unicodeScalars {
            if splitters.contains(scalar) {
                parts.append(current)
                current = []
            } else {
                current.append(scalar)
            }
        }
        parts.append(current)

        for part in parts {
            let key = normalize(String(String.UnicodeScalarView(part)))
            if !key.isEmpty { keys.insert(key) }
        }
        // 分割せずに全体を1つとして見た場合も許容する
        let whole = normalize(text)
        if !whole.isEmpty { keys.insert(whole) }

        return keys
    }

    // MARK: - 判定

    /// 3値判定。`answers` は許容される読み（ひらがな）のリスト。
    public static func judge(_ userInput: String, answers: [String]) -> Judgement {
        let userKeys = variants(userInput)
        if userKeys.isEmpty { return .wrong }

        var answerKeys = Set<String>()
        for answer in answers {
            answerKeys.formUnion(variants(answer))
        }
        if answerKeys.isEmpty { return .wrong }

        // 段2・段3: 正規化後の完全一致
        if !userKeys.isDisjoint(with: answerKeys) { return .correct }

        // 段4: 編集距離によるタイプミス許容
        for user in userKeys {
            let userScalars = Array(user.unicodeScalars)
            for answer in answerKeys {
                let answerScalars = Array(answer.unicodeScalars)
                if editDistance(userScalars, answerScalars)
                    <= distanceThreshold(answerScalars.count) {
                    return .unsure
                }
            }
        }

        // 部分一致は「惜しい」扱いにしてユーザーに委ねる。
        // 漢字は1文字でも意味を持つので許容するが、かな1文字（「る」など）は
        // 何にでも部分一致してしまうので除外する。
        for user in userKeys {
            let count = user.unicodeScalars.count
            let singleKanji = count == 1
                && user.unicodeScalars.allSatisfy(isKanji)
            guard count >= 2 || singleKanji else { continue }
            for answer in answerKeys where answer.contains(user) || user.contains(answer) {
                return .unsure
            }
        }

        return .wrong
    }

    // MARK: - 部品

    private static func removeParenthesised(
        _ scalars: [Unicode.Scalar]
    ) -> [Unicode.Scalar] {
        var out: [Unicode.Scalar] = []
        var index = 0
        while index < scalars.count {
            guard openers.contains(scalars[index]) else {
                out.append(scalars[index])
                index += 1
                continue
            }
            // 対応する閉じ括弧を探す。無ければ括弧文字をそのまま残す
            // （Python 側の正規表現もマッチしないため）。
            var scan = index + 1
            while scan < scalars.count && !closers.contains(scalars[scan]) {
                scan += 1
            }
            if scan < scalars.count {
                index = scan + 1
            } else {
                out.append(scalars[index])
                index += 1
            }
        }
        return out
    }

    private static func katakanaToHiragana(_ scalar: Unicode.Scalar) -> Unicode.Scalar {
        // ァ(U+30A1)〜ヶ(U+30F6) のみ。長音符やヽヾは対象外。
        guard (0x30A1...0x30F6).contains(scalar.value),
              let converted = Unicode.Scalar(scalar.value - 0x60)
        else { return scalar }
        return converted
    }

    private static func stripLeadingParticles(
        _ scalars: [Unicode.Scalar]
    ) -> [Unicode.Scalar] {
        var result = scalars
        while result.count > 2, let first = result.first,
              leadingParticles.contains(first) {
            result.removeFirst()
        }
        return result
    }

    /// 語尾の揺れを吸収する。1回だけ落とす（過剰除去を避ける）。
    private static func stripSuffix(_ scalars: [Unicode.Scalar]) -> [Unicode.Scalar] {
        for suffix in suffixes {
            guard scalars.count >= suffix.count,
                  Array(scalars.suffix(suffix.count)) == suffix
            else { continue }
            // 1文字の語尾は「おんな」「さかな」のような3文字語を壊してしまうので、
            // 4文字以上のときだけ落とす。
            let minLength = suffix.count == 1 ? 4 : suffix.count + 2
            if scalars.count >= minLength {
                return Array(scalars.dropLast(suffix.count))
            }
        }
        return scalars
    }

    private static func isKanji(_ scalar: Unicode.Scalar) -> Bool {
        // Python 側の "一" <= ch <= "鿿" と同じ範囲
        (0x4E00...0x9FFF).contains(scalar.value)
    }

    /// 文字列長に応じたタイプミス許容量。
    static func distanceThreshold(_ length: Int) -> Int {
        if length <= 3 { return 0 }
        if length <= 6 { return 1 }
        return 2
    }

    /// レーベンシュタイン距離。
    static func editDistance(_ a: [Unicode.Scalar], _ b: [Unicode.Scalar]) -> Int {
        if a == b { return 0 }
        let (long, short) = a.count >= b.count ? (a, b) : (b, a)
        if short.isEmpty { return long.count }

        var previous = Array(0...short.count)
        var current = [Int](repeating: 0, count: short.count + 1)

        for (i, lhs) in long.enumerated() {
            current[0] = i + 1
            for (j, rhs) in short.enumerated() {
                let substitution = previous[j] + (lhs == rhs ? 0 : 1)
                current[j + 1] = min(previous[j + 1] + 1,
                                     current[j] + 1,
                                     substitution)
            }
            swap(&previous, &current)
        }
        return previous[short.count]
    }
}
