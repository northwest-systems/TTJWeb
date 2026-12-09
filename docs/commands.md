# TTJWeb コマンドリファレンス

TTJWeb の作業ツリーで実行します。`uv` が対応する Python（3.10 以降）を用意します。公開リリースの更新には Git と Cargo も使います。Git は公開タグのソースを取得し、Cargo は対応する TTJCore をビルドします。

## 起動と更新

| 操作 | コマンド |
| --- | --- |
| 公開リリースをインストール・更新 | `uv run --managed-python --script ttjweb update` |
| インストールした組でサーバー起動 | `uv run --managed-python --script ttjweb serve` |
| 作業ツリーのサーバーを起動 | `uv run --managed-python --script server.py` |
| 起動済みの TTJWeb を端末で開く | `uv run --managed-python --script ttjweb [URL]` |

`update` と `serve` の `--home PATH` は TTJCore のプロファイルを指定します。省略すると Core の既定プロファイルを使います。インストール先は既定で `$HOME/.local/share/ttjweb`（環境変数 `TTJWEB_HOME` で変更可能）です。

`update` は最新の公開 TTJWeb リリースと対応する TTJCore（TTJ 2.0.0 対応）を組にして配置し、旧 Core が起動中であれば停止したうえで `ttjcore migrate` により旧形式の DB（TTJ 1.2.0 など）を TTJ 2.0.0 形式へ移行します。移行前に Core が起動中だった場合は更新後の Core を再起動します。`serve` はインストール済みの TTJCore を `ensure` で準備してからサーバーを起動します。

`server.py` を直接使う場合は、先に対象の TTJ 2.0.0 対応 TTJCore を起動します。`--home PATH` で同じプロファイルを指定し、必要に応じて `--core FILE` で Core の実行ファイルを指定します。Core の起動・権限設定は [README の起動手順](../README.md#起動する) を参照してください。

### サーバーの主なオプション

| オプション | 動作 |
| --- | --- |
| `--port PORT` | 待ち受けポートを指定します。既定値は `8765`、`0` は空きポートの自動選択です。 |
| `--home PATH` | 接続する TTJCore のプロファイルを指定します。 |
| `--core FILE` | `server.py` が使う TTJ 2.0.0 対応の TTJCore 実行ファイルを指定します。 |
| `--profiles FILE` | 複数の接続先を設定した JSON を読みます。配列の先頭が既定の接続先です（TTJ/1.0.0・TTJ/1.1.0 は閲覧専用）。 |
| `--actor NAME` | 操作履歴に記録する主体名を指定します。既定値は `ttjweb` です。 |
| `--read-only` | Web UI を閲覧専用にします（変更系 RPC を `403` で拒否。環境変数 `TTJWEB_READ_ONLY` でも指定可）。 |
| `--allow-host HOST[:PORT]` | 許可する Host を追加します（複数回・カンマ区切り・環境変数 `TTJWEB_ALLOW_HOSTS` に対応）。 |
| `--auth-token TOKEN` | アクセストークン認証を有効にします（環境変数 `TTJWEB_AUTH_TOKEN` でも指定可）。 |
| `--artifact-root DIR` | 成果物プレビューを許可するフォルダを指定します（複数回指定可）。 |

## ログイン時のバックグラウンド起動

Windows と macOS で、現在のユーザーのログイン時に TTJWeb を起動します。

```sh
uv run --managed-python --script ttjweb autostart register
uv run --managed-python --script ttjweb autostart unregister
```

| `register` のオプション | 動作 |
| --- | --- |
| `--home PATH` | 使用する TTJCore プロファイルを指定します。省略すると登録時の `TTJCORE_HOME` または Core の既定値を使います。 |
| `--core FILE` | 使用する TTJCore の実行ファイルを指定します。省略するとインストール済みの組、または PATH 上の Core を使います。 |
| `--port PORT` | `1` から `65535` の固定ポートを指定します。既定値は `8765` です。 |

登録内容を変更するには、新しいオプションで `register` を実行します。解除すると、自動起動で動いている TTJWeb も停止します。

## 稼働中の URL を確認する

フォアグラウンド起動では、サーバーが実際の URL を `TTJWeb http://127.0.0.1:8765` の形式で表示します。`--port 0` で起動した場合は、表示されたポートを使います。

バックグラウンド起動では、既定の `8765` または登録時に指定したポートを確認します。TTJWeb の CLI には、稼働ポートを列挙するコマンドはありません。

PowerShell で応答を確認して URL を表示します。

```powershell
$port = 8765
$url = "http://127.0.0.1:$port/"
Invoke-WebRequest $url -TimeoutSec 3 -ErrorAction Stop | Out-Null
$url
```

macOS のシェルでは次のように確認できます。

```sh
port=8765
url="http://127.0.0.1:$port/"
curl --fail --silent --show-error --max-time 3 --output /dev/null "$url" && printf '%s\n' "$url"
```

## 端末ブラウザ

Linux または WSL では、起動済みの TTJWeb を Carbonyl などで開けます。URL の既定値は `http://127.0.0.1:8765/` です。`--browser FILE` で端末ブラウザを指定できます。

```sh
uv run --managed-python --script ttjweb 'http://127.0.0.1:8765/'
uv run --managed-python --script server.py terminal --input-assist 'http://127.0.0.1:8765/'
```

`ttjweb` の端末表示には Kitty 画像対応端末が必要です。`server.py terminal` は `--input-assist` で日本語入力と操作キーを補助し、`--pixels` で Kitty 画像表示を有効にします。この 2 つのオプションは同時に指定できません。既定の URL とブラウザは `TTJWEB_URL` と `TTJWEB_BROWSER` でも指定できます。

## コマンドのヘルプ

```sh
uv run --managed-python --script ttjweb --help
uv run --managed-python --script ttjweb update --help
uv run --managed-python --script ttjweb serve --help
uv run --managed-python --script ttjweb autostart --help
uv run --managed-python --script ttjweb autostart register --help
uv run --managed-python --script server.py --help
uv run --managed-python --script server.py terminal --help
```
