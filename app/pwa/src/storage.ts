// 学習データの永続化 (IndexedDB)。
//
// iOS の PWA はストレージが退避される可能性があるため、
// **エクスポート機能は必須**。settings 画面から JSON を書き出せるようにしてある。

import type { CardState } from "../../vocab-core/src/scheduler.ts";
import type { WordProgress } from "../../vocab-core/src/session.ts";

const DB_NAME = "eitango";
const DB_VERSION = 3;

const STORE_CARDS = "cards";
const STORE_META = "meta";
const STORE_LOG = "log";
const STORE_PROGRESS = "progress";
/** 以前 APIキーを入れていた場所。もう使わないので、起動時に中身を消す。 */
const STORE_SECRETS = "secrets";

/**
 * 解答1回の記録。
 *
 * `judgement` はローカル判定の結果、`accepted` はユーザーの最終判断。
 * この2つが食い違ったケース（判定は wrong だがユーザーは正解と申告）が、
 * 訳語データを改善するための評価データになる。必ず残すこと。
 */
export interface ReviewLog {
  id?: number;
  wordId: number;
  day: number;
  at: string;          // ISO8601
  input: string;       // ユーザーが入力した文字列
  judgement: string;   // correct / unsure / wrong
  accepted: boolean;   // 最終的に正解として扱ったか
  grade: number;
  elapsedMs: number;   // 解答までの時間
}

export interface AppMeta {
  /** 学習開始日 (YYYY-MM-DD, ローカル時刻)。FSRS の day 番号の基準。 */
  dayZero: string;
  /** 出題順を決める乱数シード。ユーザーごとに違う順序になる。 */
  seed: number;
  createdAt: string;
  /**
   * 出題対象のグループ番号。
   * 「1パートずつ覚える」ための絞り込み。空なら全グループ。
   */
  selectedGroups: number[];
  /** 問題が出たときに自動で読み上げるか */
  speechEnabled: boolean;
  /** 読み上げの音量 (0..1)。端末の音量とは別に下げられるようにする。 */
  speechVolume: number;
  /** 最後にバックアップを書き出した日 (dayZero からの日数)。-1 = 未実施。 */
  lastBackupDay: number;
  /**
   * これまでに解答した総問題数。
   * 出題の間隔（session.ts の GAPS）を数えるための時計。
   * 日付ではなく問題数で数えるので、途中でアプリを閉じても間隔は保たれる。
   */
  askedCount: number;
  /**
   * キーの連打で あ→い→う と巡回するトグル入力を使うか。
   * 切ると、中央の文字はタップ・それ以外はフリックだけで入る。
   */
  toggleInput: boolean;
  /**
   * まちがえた語を、模範解答の書き取りで締めるか。
   * 書き取りが済むまで次の問題へ進まない。
   */
  retypeOnWrong: boolean;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CARDS)) {
        db.createObjectStore(STORE_CARDS, { keyPath: "wordId" });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META);
      }
      if (!db.objectStoreNames.contains(STORE_LOG)) {
        db.createObjectStore(STORE_LOG, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(STORE_PROGRESS)) {
        db.createObjectStore(STORE_PROGRESS, { keyPath: "wordId" });
      }
      if (!db.objectStoreNames.contains(STORE_SECRETS)) {
        db.createObjectStore(STORE_SECRETS);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // iOS はアプリを裏に回しているあいだに接続を切ることがある。
      // 切れたものを使い回すと、以後の保存がすべて失敗する。
      db.onclose = () => { dbPromise = null; };
      // 別のタブが新しい版を開こうとしたら譲る。居座ると向こうが起動できない。
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  dbPromise = opening;
  return opening;
}

/**
 * 1つのトランザクションで読み書きする。全部残るか、何も残らないかのどちらか。
 *
 * 途中で例外が出たら必ず abort する。しないと、そこまでの操作
 * （読み込み前の全消去など）だけが確定してしまう。
 */
async function transact<T>(
  stores: string[],
  mode: IDBTransactionMode,
  run: (t: IDBTransaction) => IDBRequest<T> | void,
): Promise<T> {
  const attempt = async () => {
    const db = await openDB();
    const t = db.transaction(stores, mode);
    return new Promise<T>((resolve, reject) => {
      let req: IDBRequest<T> | void;
      t.oncomplete = () => resolve(req ? req.result : (undefined as T));
      t.onabort = () => reject(t.error ?? new Error("保存が中断されました"));
      try {
        req = run(t);
      } catch (e) {
        t.abort();
        reject(e);
      }
    });
  };
  try {
    return await attempt();
  } catch {
    // 接続が切れていた場合に備え、開き直して一度だけやり直す。
    void dbPromise?.then((db) => db.close(), () => {});
    dbPromise = null;
    return attempt();
  }
}

function tx<T>(
  store: string,
  mode: IDBTransactionMode,
  run: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return transact([store], mode, (t) => run(t.objectStore(store)));
}

// --- カード ---

export async function loadCards(): Promise<CardState[]> {
  return tx<CardState[]>(STORE_CARDS, "readonly", (s) => s.getAll());
}

/** 1問ぶんの記録。 */
export interface AnswerRecord {
  card: CardState;
  progress: WordProgress;
  log: ReviewLog;
}

/** 解答の記録をまとめて残す。一部だけ残ることはない。 */
export async function saveAnswers(meta: AppMeta, records: readonly AnswerRecord[]): Promise<void> {
  await transact([STORE_META, STORE_CARDS, STORE_PROGRESS, STORE_LOG], "readwrite", (t) => {
    t.objectStore(STORE_META).put(meta, "app");
    for (const r of records) {
      t.objectStore(STORE_CARDS).put(r.card);
      t.objectStore(STORE_PROGRESS).put(r.progress);
      t.objectStore(STORE_LOG).add(r.log);
    }
  });
}

// --- 保存領域の保護 ---
//
// ブラウザは容量が足りなくなると、使っていないサイトのデータから消していく
// （least-recently-used）。ただし「永続モード」を与えられたオリジンは
// その対象から外れる。Safari 17 / iOS 17 以降はホーム画面アプリとして
// 開かれていることを根拠に、この要求をだいたい通してくれる。
//
// ここが通れば、ユーザーが手でバックアップを取らなくても消えなくなる。
// 参考: https://webkit.org/blog/14403/updates-to-storage-policy/

export type PersistState = "persisted" | "denied" | "unsupported";

function storageManager(): StorageManager | null {
  if (typeof navigator === "undefined") return null;
  const s = navigator.storage;
  return s && typeof s.persisted === "function" ? s : null;
}

/** いまの保存状態を調べる（要求はしない）。 */
export async function persistState(): Promise<PersistState> {
  const s = storageManager();
  if (!s) return "unsupported";
  try {
    return (await s.persisted()) ? "persisted" : "denied";
  } catch {
    return "unsupported";
  }
}

/**
 * 永続モードを要求する。
 *
 * 断られても学習はできるので、例外は投げず状態だけ返す。
 * ブラウザによってはユーザー操作の中でないと通らないので、
 * 起動時と設定画面のボタンの両方から呼ぶ。
 */
export async function requestPersist(): Promise<PersistState> {
  const s = storageManager();
  if (!s || typeof s.persist !== "function") return "unsupported";
  try {
    if (await s.persisted()) return "persisted";
    return (await s.persist()) ? "persisted" : "denied";
  } catch {
    return "unsupported";
  }
}

// --- 連続正解数 ---

export async function loadProgress(): Promise<WordProgress[]> {
  return tx<WordProgress[]>(STORE_PROGRESS, "readonly", (s) => s.getAll());
}

// --- メタ情報 ---

/** 以前のバージョンが端末に残した APIキーを消す。 */
export async function clearSecrets(): Promise<void> {
  await tx(STORE_SECRETS, "readwrite", (s) => s.clear());
}

export async function loadMeta(): Promise<AppMeta | null> {
  const value = await tx<AppMeta | undefined>(STORE_META, "readonly", (s) =>
    s.get("app"),
  );
  return value ?? null;
}

export async function saveMeta(meta: AppMeta): Promise<void> {
  await tx(STORE_META, "readwrite", (s) => s.put(meta, "app"));
}

// --- 解答ログ ---

export async function loadLogs(): Promise<ReviewLog[]> {
  return tx<ReviewLog[]>(STORE_LOG, "readonly", (s) => s.getAll());
}

// --- 日付 ---

/** ローカル時刻の YYYY-MM-DD。 */
export function localDateString(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * dayZero からの経過日数。FSRS の day 番号。
 *
 * タイムゾーンやサマータイムで1日ずれないよう、UTC 正午どうしの差で数える。
 */
export function dayIndex(dayZero: string, today: string = localDateString()): number {
  const toNoonUTC = (s: string) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, m - 1, d, 12);
  };
  const diff = toNoonUTC(today) - toNoonUTC(dayZero);
  return Math.max(0, Math.round(diff / 86_400_000));
}

// --- エクスポート / インポート ---

export interface Backup {
  format: "eitango-backup";
  version: 1;
  exportedAt: string;
  meta: AppMeta | null;
  cards: CardState[];
  logs: ReviewLog[];
  /** version 1 のバックアップには無い */
  progress?: WordProgress[];
}

export async function exportBackup(): Promise<Backup> {
  const [meta, cards, logs, progress] = await Promise.all([
    loadMeta(),
    loadCards(),
    loadLogs(),
    loadProgress(),
  ]);
  return {
    format: "eitango-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    meta,
    cards,
    logs,
    progress,
  };
}

/**
 * 読み込む前に形を確かめる。
 * 壊れた値を入れてしまうと、次から起動できなくなる。
 */
function assertBackup(b: Backup): void {
  if (b?.format !== "eitango-backup") {
    throw new Error("このファイルはこのアプリのバックアップではありません。");
  }
  const lists = [b.cards, b.logs, b.progress ?? []];
  const wordIdsOk = lists.every(
    (list) => Array.isArray(list) && list.every((x) => Number.isInteger(x?.wordId)),
  );
  const m = b.meta;
  const metaOk =
    !m ||
    (/^\d{4}-\d{2}-\d{2}$/.test(String(m.dayZero)) &&
      Number.isInteger(m.seed) &&
      (m.selectedGroups === undefined ||
        (Array.isArray(m.selectedGroups) && m.selectedGroups.every(Number.isInteger))));
  if (!wordIdsOk || !metaOk) {
    throw new Error("ファイルが壊れています。いまの学習データはそのままです。");
  }
}

export async function importBackup(backup: Backup): Promise<void> {
  assertBackup(backup);
  await transact([STORE_CARDS, STORE_META, STORE_LOG, STORE_PROGRESS], "readwrite", (t) => {
    t.objectStore(STORE_CARDS).clear();
    t.objectStore(STORE_LOG).clear();
    t.objectStore(STORE_PROGRESS).clear();
    for (const c of backup.cards) t.objectStore(STORE_CARDS).put(c);
    for (const p of backup.progress ?? []) t.objectStore(STORE_PROGRESS).put(p);
    for (const { id, ...rest } of backup.logs) t.objectStore(STORE_LOG).add(rest);
    if (backup.meta) t.objectStore(STORE_META).put(backup.meta, "app");
  });
}

/** 学習データを全消去する（設定画面から明示的に呼ぶ）。 */
export async function clearAll(): Promise<void> {
  const stores = [STORE_CARDS, STORE_META, STORE_LOG, STORE_PROGRESS];
  await transact(stores, "readwrite", (t) => {
    for (const name of stores) t.objectStore(name).clear();
  });
}
