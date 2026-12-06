# 永続部屋のバックアップ

Cloudflare版では、アカウントが所有する永続部屋の卓の状態、部屋の設定、役割をR2に保存します。入室者がいる間は設定した間隔で、最後の人が退室したときはその時点で、前回の保存から内容が変わっていれば自動でバックアップします。所有者はロビーから手動でも保存できます。

| 環境変数 | 既定値 | 指定できる範囲 |
| --- | --- | --- |
| `BACKUP_INTERVAL_MINUTES` | 30分 | 1〜1440 |
| `BACKUP_AUTO_KEEP` | 20件 | 1〜1000 |
| `BACKUP_MANUAL_KEEP` | 5件 | 1〜1000 |

自動分は古いものから削除します。手動分が上限に達したら、所有者が1件削除してから次を作ります。バックアップが参照する画像と音は、卓から削除されても最後の参照が消えるまでR2に残り、部屋の容量上限からは除かれます。バックアップに使う容量はロビーで見られます。部屋を削除すると、その部屋のバックアップもすべて消えます。

復元すると同じ所有者の新しい部屋ができ、所有上限の10部屋に数えます。画像と音のコピーが終わるまでロビーに「復元中」と出ます。コピー元の部屋と使用中のバックアップは、復元が完了するか復元先を削除するまで消せません。復元先が「復元に失敗しました」になったら、Workerログに出た原因を解消し、失敗した部屋を削除してからやり直してください。卓の状態が大きい場合は、メモリ使用量を抑えるためバックアップを拒みます。自動バックアップが失敗すると、次に成功するまでロビーのバックアップ画面に警告が出ます。

## 方法A。Googleドライブへの日次コピー

1. Googleドライブのパソコン版で同期するフォルダーを用意します。R2で対象バケットだけを読めるS3 APIトークンを作り、Windowsのタスクを実行するユーザーのrclone設定に登録します。
2. 以下をPowerShellスクリプトに保存し、Windowsのタスクスケジューラで1日1回、Googleドライブを使うユーザーで実行します。rcloneの設定ファイルは同期フォルダーの外に置きます。

```ini
[axe-r2]
type = s3
provider = Cloudflare
access_key_id = <R2_ACCESS_KEY_ID>
secret_access_key = <R2_SECRET_ACCESS_KEY>
endpoint = https://<ACCOUNT_ID>.r2.cloudflarestorage.com
region = auto
```

```powershell
$backup = 'D:\Google Drive\axe-r2'
rclone sync axe-r2:<BUCKET> $backup --include '/backups/**' --include '/rooms/**'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
rclone lsjson axe-r2:<BUCKET> --recursive --metadata --include '/rooms/**' |
  Set-Content -Encoding utf8 (Join-Path $backup 'asset-metadata.json')
exit $LASTEXITCODE
```

`sync`はR2で消えたファイルを次回の同期でローカルからも消します。日次でコピーした時点へ戻せる期間は、Googleドライブで残っている世代に依存します。

R2だけを失った場合は、日次コピーを確保して同期タスクを止めます。書き込み権限のあるトークンで、対象の部屋キーに絞って必要なオブジェクトを元のパスへ戻します。`asset-metadata.json`に記録したContent-TypeやカスタムメタデータもR2側で戻してから、ロビーのバックアップ一覧で復元します。

```powershell
rclone copy 'D:\Google Drive\axe-r2' axe-r2-write:<BUCKET> `
  --include '/backups/<ROOM_KEY>/**' --include '/rooms/<ROOM_KEY>/**'
```

バックアップ一覧の索引と所有者情報はDurable ObjectsのSQLiteにあります。日次コピーからR2だけを戻しても、消えた索引や所有者情報は戻りません。元の部屋を失ったときは、R2に戻した直後に運用コードから`ACCOUNTS.getByName(accountKey).createOwnedRoom(init, { roomKey: 元の部屋キー, id: バックアップID })`を呼ぶと、索引を使わず新しい部屋に読み込めます。`init`には新しい部屋キー（32桁のランダムな16進数）、表示ID、部屋名、空のパスワード、`persistent: true`、復元先の所有者のアカウントに対応する`creatorUserId`と`host`を渡します。通常どおり所有上限を適用します。

## 最終手段。Durable Objectsの時点復旧

SQLiteを使うDurable Objectで、過去30日以内の時点への復旧ができます。対象DOの内部で`ctx.storage.getBookmarkForTime(timestamp)`を呼び、その値で`ctx.storage.onNextSessionRestoreBookmark(bookmark)`を待ちます。戻り値の取り消し用ブックマークを保存してから`ctx.abort()`でDOを再起動します。管理公開APIは設けていないため、対象DOにだけ届く一時的な運用コードから実行します。

時点復旧はそのDOのSQLiteとKVを巻き戻します。R2や別のDOは戻らないため、R2の日次コピー、部屋の索引、ロビーと所有者の記録を照合してから利用を再開します。

[Cloudflare公式の時点復旧API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#point-in-time-recovery-pitr)
