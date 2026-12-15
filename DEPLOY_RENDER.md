# Render 公開手順

このアプリは `translations.ja.json` と `rules.json` を更新するため、永続ディスク付きの公開先が必要です。
ここでは Render を使う想定でまとめます。

## 事前準備

必要なもの:

- GitHub アカウント
- Render アカウント
- このディレクトリ一式

## 1. GitHub に置く

このディレクトリを GitHub リポジトリに push します。

commit しないもの:

- `.env`
- `deploy_data_test/`
- `data/`

最低限含めるもの:

- `extract_individual_matches.js`
- `server.js`
- `public/`
- `translations.ja.json`
- `rules.json`
- `.cache/`
- `Dockerfile`
- `render.yaml`

## 2. Render で新規作成

1. Render にログイン
2. `New +` を押す
3. `Blueprint` を選ぶ
4. GitHub リポジトリを接続
5. `render.yaml` を読み込ませる

これで Web Service と永続ディスクの設定が自動で入ります。

## 3. 環境変数を入れる

Render の管理画面で `ADMIN_TOKEN` を設定します。

例:

```text
ADMIN_TOKEN=長くて推測されにくい文字列
```

これは辞書・ルール編集用の管理トークンです。

## 4. デプロイ完了後の確認

公開 URL を開いて確認します。

確認ポイント:

1. トップ画面が開く
2. 試合検索が動く
3. `Admin Token` 欄に `ADMIN_TOKEN` と同じ値を入れる
4. `Translations JSON` の `Load` が動く
5. 一括追加して `Save` が動く

## 5. 運用の考え方

- 検索だけ使う人は `Admin Token` 不要
- 辞書やルールを触る人だけ `Admin Token` を知っていればよい
- 辞書とルールは永続ディスクに保存される

### 夜間の記録照合

夜間取得と索引更新のあと、既定で最大8大会（取得分と過去分の持ち回り）を照合します。
Render のログで `[match-coverage]` を検索すると、公式結果にある試合やゲームスコアの欠落だけが出ます。
原本を軽量化の際に削除する場合は、保存直後の記録を照合に使います。既に原本がない大会では原本の判定を省略します。
原本に試合コードだけが残り、カードやスコアがない場合は `missing_result_details` として試合そのものの欠落と分けます。
公式結果が空・取得不可だった大会も欠落には数えず、確認件数は `/api/health` の `operations.nightlyWttCrawl.coverageAudit` に記録します。

### 全日本の開催中の出力

データソースを「全日本」にして、大会ID欄に公式速報の年度（例: `2026` は2026年度）または同じサイトの `AJ/result.../` のURLを指定します。
2026年度以降は「出力する」を押すごとに公式速報を確認し、掲載済みの結果を出します。取得できないときは直前までの結果を表示します。
2025年度以前の確定アーカイブはそのまま利用します。

## トラブル時

### 画面は開くが編集できない

- `Admin Token` 欄に正しい値を入れているか確認
- Render の `ADMIN_TOKEN` 設定と一致しているか確認

### デプロイは通るが辞書変更が消える

- 永続ディスクが付いているか確認
- `DATA_DIR=/var/data` が入っているか確認

### 検索結果が 0 件

- 大会前で結果 API がまだ空の可能性があります
- `eventId` と `gender` と `round` を確認してください
