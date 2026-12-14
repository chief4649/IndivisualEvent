# ローカル検索

本番の記録JSONと辞書を専用スナップショットへ同期し、ローカルのSQLiteインデックスで検索します。自然言語の解釈はCodexが担当し、AI APIは追加しません。本番の検索処理やインデックスは変更しません。

## 本番との区別

- 本番: https://ttreport-individual.onrender.com/
- ローカル: http://127.0.0.1:3210/
- ローカル画面のタイトルは「【ローカル】卓レポ記録検索」、上部に「LOCAL / ローカル検索・本番ではありません」を常時表示します。
- 同期日時を表示し、24時間以上経過したデータには注意を表示します。同期完了後も、その後に本番へ追加された結果は次回同期まで含まれません。

## 初回同期・差分同期

Node.js 22.17以降が必要です。管理トークンを環境変数 `LOCAL_SYNC_ADMIN_TOKEN` に設定し、以下を実行します。トークンをソースや引数に書いたり、コミットしたりしないでください。

```sh
npm run sync:local
npm run status:local
```

取得元は `LOCAL_SYNC_BASE_URL`、保存先は `LOCAL_SEARCH_DIR` で変更できます。既定保存先はリポジトリ内の `data/local-search/` です。このディレクトリはGit管理対象外です。リポジトリ内の既存データは上書きしません。

同期は読み取り専用の管理APIを使用します。初回でも、既存ローカルファイルと本番のSHA-256が一致すればコピーして再利用します。次回以降は変更分だけ取得します。取得ファイルの検証と索引作成が成功するまで、検索対象のスナップショットは切り替えません。取得失敗時は前回成功分を維持します。削除されたファイルは次のスナップショットに含めません。

検証済みの取得ファイルは専用保存先の `downloads/` にも保持するため、通信や索引作成に失敗しても再取得せずに再試行できます。このキャッシュも再利用時にチェックサムを確認します。

本番側の専用APIは `ADMIN_TOKEN` 必須です。

- `GET /api/admin/local-sync-manifest`
- `GET /api/admin/local-sync-file?path=...&sha256=...`

同期できるのは許可したJSONと記録ディレクトリだけです。秘密情報、`.env`、ログ、任意のファイルは取得できません。

## ローカル画面

```sh
npm run start:local
```

`127.0.0.1` のみにバインドします。本番への検索通信や公式サイトへの自動取得は行いません。画面内に同期用の管理ボタンは追加しません。

## Codexから検索

```sh
npm run search:local -- players --q 松島
npm run search:local -- --player "MATSUSHIMA Sora" --from 2026-01-01 --to 2026-12-31 --discipline singles
npm run search:local -- --player "MATSUSHIMA Sora" --opponent "QIU Dang"
npm run search:local -- events --q "United States Smash"
npm run search:local -- --event 3242
npm run search:local -- --event TTE2784
npm run search:local -- --event 2025 --source zennihon
```

このチャットでは「松島輝空の今年のシングルス戦績を出して」のように依頼できます。Codexが選手候補と同期状態を確認し、必要な日付・種目条件を付けて検索します。人物が曖昧な場合は候補を確認し、別姓・旧姓を自動で統合しません。

## 記録の完全性

- 数字IDと `TTE` ID、全日本の年度IDを分離します。
- 記録出力はオリジナルJSONが元データです。slimしか残っていない大会は検索上の存在確認に使いますが、得点出力の代用にはしません。不足大会を警告します。
- 同期できたファイルの網羅と、大会そのものの全試合収録は別です。本番側に未収録・不完全な大会まで自動補完したことにはなりません。
- API保存データに `match_card: null` のような試合本体のない行がある場合は、得点を作らず、不足件数と大会IDを警告します。知らない形式や破損JSONを無視して同期成功にすることはありません。
- 大会記録は初戦から決勝、選手戦績・H2Hは決勝側からの順を維持します。
- 自動同期の定期ジョブは作成しません。更新が必要なときに差分同期を実行します。

同一人物と確認済みの別名は `player_identity_aliases.js` で明示管理します。`MOREGARDH Truls` / `MOREGARD Truls` と `FALCK Mattias` / `KARLSSON Mattias` は戦績・H2Hをまとめて検索しますが、試合の出力名は原本・既存辞書の当時の表記を維持します。他の改姓や似た名前を自動で統合することはありません。
