import Foundation

/// 1語ぶんの単語データ。`out/vocabulary.json` の構造に対応する。
///
/// 表示（漢字）と判定（読み）を分離しているのが要点。
/// 解答はひらがなのみで入力されるため、判定は `answers` とだけ突き合わせる。
public struct Word: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    /// 出題する英単語
    public let word: String
    /// 画面に出す訳（漢字 or かな）
    public let meaning: String
    /// 代表の読み（ひらがな）
    public let reading: String
    /// 判定に使う許容読みのリスト（ひらがな）。先頭が代表。
    public let answers: [String]
    public let pos: PartOfSpeech
    /// 1〜5。頻度から求めた近似値で、FSRS の初期難易度に使う。
    public let difficulty: Int
    public let tier: String
}

public enum PartOfSpeech: String, Codable, Sendable {
    case noun, verb, adjective, adverb, conjunction
    case particle, interjection, expression, affix

    public var label: String {
        switch self {
        case .noun: "名詞"
        case .verb: "動詞"
        case .adjective: "形容詞"
        case .adverb: "副詞"
        case .conjunction: "接続詞"
        case .particle: "助詞"
        case .interjection: "感動詞"
        case .expression: "表現"
        case .affix: "接辞"
        }
    }
}

public struct VocabularyMetadata: Codable, Sendable {
    public let version: Int
    public let generatedAt: String
    public let wordCount: Int
    public let answerScript: String
    public let license: String
    public let sources: [String]
    public let attributionRequired: Bool

    private enum CodingKeys: String, CodingKey {
        case version
        case generatedAt = "generated_at"
        case wordCount = "word_count"
        case answerScript = "answer_script"
        case license
        case sources
        case attributionRequired = "attribution_required"
    }
}

public struct Vocabulary: Codable, Sendable {
    public let meta: VocabularyMetadata
    public let words: [Word]

    public static func load(from url: URL) throws -> Vocabulary {
        try JSONDecoder().decode(Vocabulary.self, from: Data(contentsOf: url))
    }

    /// アプリのバンドルから読み込む。
    public static func loadBundled(
        named name: String = "vocabulary",
        in bundle: Bundle = .main
    ) throws -> Vocabulary {
        guard let url = bundle.url(forResource: name, withExtension: "json") else {
            throw CocoaError(.fileNoSuchFile)
        }
        return try load(from: url)
    }
}
