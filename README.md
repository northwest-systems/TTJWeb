# TTJWeb

TTJCoreを通常のブラウザ・Orca内ブラウザから操作するローカル専用UIです。Project・Task・Ticketと順序付きJobを登録し、Job の状態、任意の Run、達成条件の確認と完了を記録できます。

[コマンドリファレンス](docs/commands.md)で、起動・更新・自動起動登録と稼働 URL の確認方法を参照できます。

## 表示形式とレスポンシブ対応

URLで4つの表示形式を切り替えられます。ブラウザの戻る・進む履歴や直リンクにも対応しています。

- ツリー：`/?view=tree`（`/tree` も利用可能） — Task配下のTicketと先行依存のつながりをパン＆ズーム可能なインタラクティブツリーで表示（カード中央からの直角分岐・収束点と非接続交差のまたぐ半円を描き分け）
- カンバン：`/?view=kanban`（`/kanban` も利用可能） — 作業状態（未着手・作業中・待機・保留/障害・完了・中止）ごとのボード表示
- リスト：`/?view=list`（`/list` も利用可能） — TaskとTicketの目標・状態・担当を一覧表示
- タイムライン：`/?view=timeline`（`/timeline` も利用可能） — Task・Ticket の作成・削除・状態変更と、Ticket ごとの現在 Job の最新の状態変更を表示します。

選択中のProject・Task・Ticketはクエリパラメータ（`project` / `task` / `ticket`）で保持されます。フィルタポップオーバーから進行対象のみ・ステータス・担当者・キーワード検索を組み合わせてツリー・カンバン・リストへ一貫適用できます。右上の歯車アイコンから設定モーダル（テーマ・表示タイムゾーン・接続情報・Jobアイコンキー一覧・Project/Worker管理）を、本アイコンからProjectの記録・知識（Knowledge）を管理できます。

## 必要なもの

- [uv](https://docs.astral.sh/uv/getting-started/installation/)。TTJWeb の起動に必要な Python 3.10 以降を管理し、初回に必要なら取得します。TTJWeb は標準ライブラリを使います。
- TTJ 1.2.0 に対応する TTJCore。Ticket と Job の詳細では、対象の作業文脈を表示します。
- 同じPCのブラウザ。HTML・CSS・JavaScript（ESM）はbuildなしで配信します。

## 起動する

先に利用する TTJCore のプロファイルを起動します。

PowerShell 7：

~~~powershell
ttjcore --home ~/sample/path/sample.profile ensure
uv run --managed-python --script server.py --home ~/sample/path/sample.profile
~~~

Bash：

~~~bash
ttjcore --home ~/sample/path/sample.profile ensure
uv run --managed-python --script server.py --home ~/sample/path/sample.profile
~~~

表示されたhttp://127.0.0.1:8765を開きます。CoreがPATHにない場合は--coreに実行ファイルのパス（例: `~/sample/path/ttjcore`）、ポートを変える場合は--portを指定します。--port 0は空きポートを使います。--actorで操作履歴に記録する主体名を指定できます。

複数の起動済み Core を同じ TTJWeb で参照するには、サーバー側の JSON ファイルを `uv run --managed-python --script server.py --profiles profiles.json` で指定し、画面の「設定」から Core プロファイルを選びます。配列の先頭が既定の接続先です。`command` には実行ファイルと起動引数を配列で指定します。`home` を省略すると Core 側の既定プロファイルを使い、`actor` を省略すると `ttjweb` を使います。TTJ/1.0.0 と TTJ/1.1.0 の接続先は閲覧専用です。

```json
[
  {"id": "sample", "label": "サンプル", "command": ["ttjcore"], "home": "sample-profile", "protocol": "TTJ/1.2.0"},
  {"id": "legacy", "label": "既存プロジェクト", "command": ["ttjcore-legacy"], "protocol": "TTJ/1.0.0"}
]
```

## 端末ブラウザで開く

Carbonyl が利用できる Linux または WSL の端末で、起動済みの TTJWeb を開けます。サーバーが表示したループバック URL を指定します。

~~~bash
uv run --managed-python --script server.py terminal 'http://127.0.0.1:8765/'
~~~

Carbonyl が PATH にない場合や別の対応ブラウザを使う場合は、`--browser` で URL を引数として受け取る実行ファイルを指定します。Windows の TTJWeb を WSL から開く場合は、WSL 側から到達できるループバック URL を渡します。

Orca の端末などで Carbonyl の日本語入力や Tab 操作がうまく通らない場合は、Linux または WSL で `--input-assist` を付けます。

~~~bash
uv run --managed-python --script server.py terminal --input-assist 'http://127.0.0.1:8765/'
~~~

端末で確定した UTF-8 文字列と Tab、Shift+Tab、Enter、Esc、矢印などを Chromium に渡します。マウスは Carbonyl が処理します。Ctrl+C で端末ブラウザを終了できます。

Orca などの Kitty 画像対応端末では、`--pixels` でページをピクセル画像として表示できます。日本語や細い罫線を読みやすくし、入力補助も有効になります。

~~~bash
uv run --managed-python --script server.py terminal --pixels 'http://127.0.0.1:8765/'
~~~

### `ttjweb` コマンドで開く

Linux または WSL で、この作業ツリーの `ttjweb` を PATH の通ったディレクトリから使えます。たとえば、作業ツリー内で実行権限を付け、既存の `~/.local/bin` にシンボリックリンクを作ります。

~~~bash
chmod +x ttjweb
ln -s "$(pwd)/ttjweb" ~/.local/bin/ttjweb
ttjweb
~~~

既定では起動済みの `http://127.0.0.1:8765/` を開きます。別のポートやプロファイルを使う場合は URL または `TTJWEB_URL` を指定します。Carbonyl が PATH にない場合は `--browser` または `TTJWEB_BROWSER` を使います。

Linux・WSL シェルや端末マルチプレクサーのペインでも同じコマンドを使います。Kitty 画像表示に対応していることが必要です。対応していない端末ではエラーを表示して終了します。マルチプレクサーを使う場合は、外側の端末まで画像を届けられる構成が必要です。

### 公開リリースへの更新

`ttjweb update` は最新の公開 TTJWeb リリースと、そこに指定された互換 TTJCore リリースを組にしてインストールします。Git はリリースタグの取得に、Rust の Cargo は TTJCore のビルドに使います。

~~~bash
uv run --managed-python --script ttjweb update --home ~/sample/path/sample.profile
uv run --managed-python --script ttjweb serve --home ~/sample/path/sample.profile
~~~

`--home` を省略すると TTJCore の既定プロファイルを選びます。更新時にその DB が TTJ 1.1.0 形式なら、保存済みの履歴や表示設定を引き継いで 1.2.0 へ移行します。対象の Core が起動中なら更新後の Core を起動します。TTJWeb サーバーの起動には `ttjweb serve` を使うと、インストールした組を利用できます。起動中のサーバーには次回起動から適用されます。

## ログイン時に自動起動する

Windows と macOS では、次のコマンドで現在のユーザーのログイン時に TTJWeb と TTJCore をバックグラウンドで起動できます。登録済みの設定は `register` を再実行すると更新できます。解除すると、自動起動で動いている TTJWeb も停止します。

```sh
uv run --managed-python --script ttjweb autostart register --home ~/sample/path/sample.profile
uv run --managed-python --script ttjweb autostart unregister
```

ログイン時には、登録時に uv が選んだ管理対象の Python で TTJWeb を起動します。その Python を削除した場合は、再登録してください。

`--home` を省略すると、登録時の `TTJCORE_HOME` または TTJCore の既定プロファイルを使います。公開リリースを `ttjweb update` でインストールしていない場合は、対応する TTJCore を PATH に置くか、`--core` で実行ファイルを指定してください。ポートは `--port` で指定でき、既定ではログイン後に `http://127.0.0.1:8765/` を開きます。

## 作業の流れ

Job 1件で終わる作業は「Taskを追加」で「OneShot（Job 1件）」を選びます。題名・完了条件と担当 Worker を入力すると、通常の Task・Ticket・Job が1件ずつ作成されます。Task と Job は同じ題名と完了条件を使います。

1. Project を作成し、Task の題名と完了条件を登録する。
2. 担当 Worker を選ぶ。必要なら Worker を登録する。
3. Ticket と各 Job の題名を入力し、Ticket に担当 Worker と Job 列を登録する。担当と Job 計画は確定後に変更できない。
4. Ticket 詳細または現在の Job 詳細の「Jobの状態を変更」で開始や再開を記録する。試行を記録する Job は作成時に「Runを使う」を選ぶ。
5. 実行中の Run があれば終了し、証拠を完了条件に照らして Job を完了する。全 Job 終了後の Ticket は Core が集約する。Task は完了条件を確認して明示的に完了する。

未終了 Ticket の作業範囲内で Job を補う場合は、Ticket 詳細の「末尾にJobを追加」から、1回に限り複数の Job をまとめて追加できます。保留・中止時の外部processの停止は実行側の責務です。

「端末監視コマンドをコピー」で、同じCore/profileを参照するOSC 7501監視コマンドを取得できます。Orca の端末で実行すると、現在の Job と状態を表示します。CoreがWSL内で動いている場合はWindows PowerShell向けのwslコマンドを生成します。

## 接続と権限

デフォルトではサーバーは `127.0.0.1` だけで待ち受け、`127.0.0.1:<port>` / `localhost:<port>` の `Host` と同じ画面の `http://<Host>` `Origin` からの JSON 操作だけを受け付けます。Core の IPC token や DB をブラウザへ公開しません。Task等の操作履歴に記録する actor はサーバー起動時の設定で固定し、実行 actor は対象 Ticket の担当 Worker とし、現在の Job または Run を照合します。ブラウザから指定された actor や mode を信用しません。

Core への操作は `ttjcore rpc` で中継します。DB には直接接続せず、Core の revision・認可・原子的な変更と履歴を使います。状態更新は既存 event を待ち受けて再取得します。

## スマホから SSH なしでアクセスする（Tailscale Serve）

`tailscale serve` を併用することで、SSH ポートフォワーディングなしで tailnet 内のスマホ・タブレットから HTTPS 経由で安全に開けます。既存の `tailscale serve` サービスが `/` を使っている場合でも、専用 HTTPS ポート（例: `8878`）を割り当てられます。

1. 許可ホストを明示指定して TTJWeb を起動する（デフォルト動作は従来どおり `127.0.0.1` 限定のまま維持されます）:

~~~powershell
uv run --managed-python --script server.py --home ~/sample/path/sample.profile --port 8878 --allow-host sample-host.tail0000.ts.net:8878
~~~

   - `--allow-host` は複数回指定・カンマ区切り・環境変数 `TTJWEB_ALLOW_HOSTS` に対応します。許可ホストに対しては `https://<Host>`（および `http://<Host>`）の同一オリジン操作のみ受け付け、他オリジンからの CSRF は引き続き `403` で拒否します。
   - 任意の追加保護オプション:
     - `--auth-token sample-token`（または環境変数 `TTJWEB_AUTH_TOKEN`）: 指定するとログイン画面（`/api/auth/login`、`HttpOnly; SameSite=Lax` Cookie、HTTPS 時は `Secure` 付与）および `Authorization: Bearer sample-token` によるトークン認証を有効化します。未指定時は Tailnet 認証のみでそのまま利用できます。
     - `--read-only`（または環境変数 `TTJWEB_READ_ONLY=1`）: 閲覧専用モード。すべての変更系 RPC を `403` で拒否し、UI の作成・編集・実行ボタンも無効化します。

2. Tailscale Serve で tailnet 内限定 HTTPS プロキシを公開する:

~~~powershell
tailscale serve --bg --https=8878 http://127.0.0.1:8878
~~~

3. スマホのブラウザから `https://sample-host.tail0000.ts.net:8878/` を開きます。ツリー画面は 1 本指パン・2 本指ピンチズームおよび上部ズームボタンに対応しています。

## テスト

~~~sh
uv run --managed-python --python '>=3.10' python -m unittest discover -s tests
node --test tests/test_views.mjs
~~~

TTJCoreの仕様とCLI操作は[TTJCore](https://github.com/northwest-systems/TTJCore)を参照してください。
