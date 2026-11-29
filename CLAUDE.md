# わたしの本棚 — 開発メモ

個人用の蔵書管理Webアプリ（約3000冊）。GitHub Pagesで公開し、iPhoneのホーム画面に追加して使う。
公開URL: https://sh-tech22.github.io/bookshelf/

## 構成（ビルド不要の素のHTML/CSS/JS）
- `index.html` … 画面とダイアログ一式
- `app.js` … すべてのロジック（IndexedDB保存、書誌API、バーコード読み取り、本棚描画、検索、GitHub自動保存）
- `style.css` … デザイン。色は `:root` の変数、ダークモード対応
- `sw.js` … オフライン用Service Worker。**app.js等を変えたら `APP` のバージョンを上げる**
- `manifest.webmanifest`, `icon*` … ホーム画面用

## データ
- 端末内: IndexedDB `bookshelf` / store `books`
- 本の項目: id, isbn, title, author, coauthors[], translators[], publisher, year, genre, note, cover(URL), coverData(撮影写真のdataURL), createdAt, updatedAt
- 自動保存: 非公開リポジトリ `SH-tech22/bookshelf-data` に `books.json` と `covers/<id>.jpg`（トークンは端末のlocalStorageのみ）
- APIキー（Google Books / Kakao）も端末のlocalStorageのみ。リポジトリに書かないこと

## 書誌データの取得元
- 日本の本(978-4): openBD → 国立国会図書館 → Google Books → Open Library
- 韓国の本(978-89/979-11): Kakao(キー必要・未設定) → Google Books → …
- 書影: openBD / 国会図書館サムネイル / Amazon(ISBN-10) / 教保文庫 / Google / Open Library
- 「⋯」→「🩺 データ取得元の診断」で端末から各APIに届くか確認できる

## ジャンル（ユーザー指定・この順で表示）
小説, 海外小説, ［韓国］小説, 詩集, 海外詩集, ［韓国］詩集, エッセイ, 海外エッセイ, ［韓国］エッセイ,
デザイン, 海外デザイン, ［韓国］デザイン, 写真集, 画集, ファッション, ライフスタイル,
雑誌, ［韓国］雑誌, 海外雑誌, 映画論, 言語論, 翻訳論, ジャーナリズム, 人文, マンガ, ZINE, 映画パンフレット
- 自動判定は `classifyGenre()`（NDC・Cコード・Googleカテゴリ＋国の判定）。違うものはユーザーが手動で直す方針

## UIの方針
- メイン画面は本棚（背表紙に縦書きタイトル）。1段15冊/20冊を画面幅に収める（横スクロールはしない）
- 詳細画面で表紙を表示
- ユーザーはiPhoneのみで操作する。説明は日本語で、手順は具体的に
