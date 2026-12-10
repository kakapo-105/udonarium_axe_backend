# Cloudflareに置く（SkyWay版）

SkyWay版のAxeで遊ぶためのトークン発行サーバーを、Cloudflare Workersに置く手順です。
部屋のサーバー（サーバー版）と同じWorkerのコードで、SkyWayのアプリIDとシークレットキーを入れると、トークンを発行します。
ターミナルでコマンドを打てる人向けで、かかる時間は30分ほどです。

準備からAxeにつなぐところまでを、このページに順に書いています。
ほかのページを先に読まなくても、上から進めれば置き終わります。

Axeから見た動きは、PHP版・Vercel版と同じです（→ [SkyWay版のしくみ](/skyway/)）。
同じWorkerにログインの3つも入れれば、部屋のサーバーとしても使えます（→ [Cloudflareに置く（サーバー版）](/server/cloudflare)）。

::: info Deployボタンは使いません
[Cloudflareに置く（サーバー版）](/server/cloudflare)のDeployボタンは、ログインの3つを入れないと先に進めません。
SkyWay版だけを置くときは、このページのとおり、手元からwranglerでデプロイします。
:::

## 0. 用意するもの

- 配信しているAxe（開いたときのURLが分かれば足ります）
- メールアドレス（SkyWayとCloudflareのアカウントを作るため）
- クレジットカードかPayPal（R2を使い始めるときに登録が要ります。無料枠の中なら請求はありません）
- Node.js 26とGitが入ったパソコン

Axeをまだ置いていないときは、先に[Axeの利用ガイド](https://xelltis.github.io/udonarium_axe/guide/quickstart)で置き場所を決めてください。

R2は、部屋のサーバーが画像と音声を置くところです。
SkyWay版だけなら使いませんが、同じWorkerのコードなので、最初のデプロイで空のバケットが1つ作られます。
空のバケットに料金はかかりません。

## 1. AxeのOriginを確かめる

トークン発行サーバーの`ACCESS_CONTROL_ALLOW_ORIGIN`という設定には、Axeを配信しているページの**Origin**を書きます。
サーバーは、ここに書いたOriginのページから来たリクエストだけを受けます。
ほかのサイトに置かれたAxeから、あなたのサーバーが使われないようにするためです。

Originは、Axeを開いたときにブラウザのアドレスバーに出るURLのうち、`https://`からホスト名（とポート）までの部分です。
パスと、末尾の`/`は含めません。

<OriginAnatomy />

| Axeを開いたときのURL                        | Origin（書く値）             |
| ------------------------------------------- | ---------------------------- |
| `https://axe.example.com/`                  | `https://axe.example.com`    |
| `https://example.com/udonarium/`            | `https://example.com`        |
| `https://yourname.github.io/udonarium_axe/` | `https://yourname.github.io` |

Axeを2つ以上の場所で配信しているときは、カンマで区切って並べます（例：`https://axe.example.com,https://www.axe.example.com`）。
`https://`と`http://`、`www`の有無、ポートの番号が違うと、別のOriginとして扱われます。

自分のAxeのOriginをメモに控えます。
このあとの手順では、`https://axe.example.com`として書きます。
Originは、あとから設定を変えて書き直せます。

## 2. SkyWayのアプリを作る

SkyWay版のAxeは、参加者どうしのやりとりに[SkyWay](https://skyway.ntt.com/)を使います。
トークン発行サーバーは、SkyWayの**アプリケーション**の**アプリケーションID**と**シークレットキー**を使って、Axeにトークンを渡します。
ここで、そのアプリケーションを作り、2つの値を控えます。

SkyWayは、NTTドコモビジネスのサービスです。
新しく作ったプロジェクトは、**Freeプラン**（無料版）で始まります。
Freeプランには、1か月に使える量（部屋に入った回数、通信の量など）の上限があり、超えるとその月は使えなくなることがあります。
2026年10月の時点では、接続は1か月に50万回まで、TURNとSFUの通信はそれぞれ1か月に500GBまでです。
使える量と、使ってよい範囲は変わることがあるので、[SkyWayの料金のページ](https://skyway.ntt.com/ja/pricing/)で確かめてください。

### SkyWayのアカウントを作る

すでにアカウントがあれば、[SkyWayのコンソール](https://console.skyway.ntt.com/login/)にログインして「プロジェクトを作る」に進みます。

1. [SkyWayのコンソールの登録ページ](https://console.skyway.ntt.com/signup)を開きます。「無料で始める」という見出しの画面です。
2. **メールアドレス**と、12文字以上の**パスワード**を入れます。
3. 利用規約とプライバシーポリシーに同意するチェックを入れ、**登録**を押します。
4. 「仮登録が完了しました」と出たら、メールを開きます。`noreply@skyway.ntt.com`から届いたメールの中のリンクを押すと、登録が終わります。メールが見当たらないときは、迷惑メールのフォルダも探してください。
5. [コンソールのログインの画面](https://console.skyway.ntt.com/login/)で、登録したメールアドレスとパスワードを入れてログインします。

ログインすると、「多要素認証のご案内」が出ることがあります。
多要素認証は、ログインのときに、パスワードのほかにスマートフォンでの確認を求めるしくみです。
設定しなくても先に進めます。
あとで設定するときは、**閉じる**を押します。

### プロジェクトを作る

SkyWayでは、アプリケーションを**プロジェクト**にまとめて置きます。
はじめてログインしたときにプロジェクトが無ければ、1つ作ります。
プロジェクトが1つも無いときは、「作成済みのプロジェクトはありません。」と出ます。

1. 画面の上の、プロジェクトを切り替えるところを開き、**プロジェクトを作成**を選びます。
2. 「新しいプロジェクトを作成する」の画面で、**プロジェクト名**に名前（例：`udonarium-axe`）を入れます。32文字まで入れられます。
3. **OK**を押します。名前は、あとから変えられます。

作ったプロジェクトは、Freeプランで始まります。

### アプリケーションを作る

1. 左のメニューの**アプリケーション一覧**を開きます。
2. 右上の**アプリケーションを作成**を押します。
3. 「アプリケーション作成」の画面で、**アプリケーション名**に名前（例：`my-axe`）を入れ、**作成**を押します。
4. アプリケーション一覧に戻り、「アプリケーションを作成しました」と出れば、できています。

アプリケーションを作れるのは、プロジェクトのオーナーと管理者です。
自分で作ったプロジェクトなら、自分がオーナーなので作れます。

身内用と公開用など、トークン発行サーバーを2つ以上置くときは、アプリケーションもそれぞれに作っておくと、使った量を分けて見られます。

### アプリケーションIDとシークレットキーを控える

**アプリケーション一覧**に、作ったアプリケーションが1枚のカードとして出ます。
カードには、**アプリケーションID**と**シークレットキー**が並んでいます。

1. アプリケーションIDをコピーして、メモに控えます。
2. シークレットキーは、伏せて表示されています。横のコピーのボタンを押すと、伏せたままコピーできます。「コピーしました」と出たら、控えに貼り付けます。中身を目で確かめたいときは、目の形のボタンを押すと表示されます。

シークレットキーは、あとからも同じカードか、アプリケーションの**詳細**の画面で見られます。

::: warning シークレットキーは人に見せない
シークレットキーを知っている人は、あなたのSkyWayのアプリケーションのトークンを作れます。
そうなると、あなたのFreeプランの量を、知らない人に使われてしまいます。
チャットやSNS、スクリーンショットには載せないでください。
漏れたかもしれないときは、作り直します。
アプリケーションの**詳細**を開き、シークレットキーの**再生成**を押して、確かめる画面でもう一度**再生成**を押します。
作り直すと、前のシークレットキーは二度と使えなくなるので、トークン発行サーバーの設定も新しいものに入れ替えます。
:::

## 3. Cloudflareのアカウントを作る

すでにCloudflareのアカウントがあれば、ログインして手順4に進みます。

1. [Cloudflareの登録ページ](https://dash.cloudflare.com/sign-up)を開きます。
2. メールアドレスとパスワードを入れて登録します。GitHubやGoogleのアカウントで登録することもできます。
3. 届いた確認のメールを開き、中のリンクを押します。

無料のプラン（Free）のままで動きます。
部屋のサーバーが使うDurable Objectsも、無料のプランで使えます。

## 4. R2とAnalytics Engineを使い始める（アカウントに一度だけ）

### R2

R2は、部屋に置いた画像と音声の置き場です。
使い始めるには、アカウントで申し込みが要ります。
無料枠（1か月に10GBの保存と、決まった回数の読み書き）の範囲なら、料金はかかりません。
ただし、申し込みには支払い方法の登録が要ります。

1. [Cloudflareのダッシュボード](https://dash.cloudflare.com/)で、左のメニューの**Storage & databases**から**R2 object storage**（または**R2**）を開き、**Overview**を開きます。
2. R2をまだ使っていないアカウントでは、R2を使い始めるための案内と、申し込みのボタン（**Add R2 subscription to my account**など）が出ます。ボタンを押します。
3. 画面に従って、支払い方法（クレジットカードかPayPal）を登録し、申し込みを済ませます。料金は、無料枠を超えて使った分だけです。
4. R2の画面に戻り、バケットの一覧（まだ空です）が出ていれば、使い始められています。

バケット（R2の中の入れ物）は、このあとのデプロイで自動で作られます。
ここでは作りません。

::: warning 申し込みを忘れるとデプロイが失敗します
R2を使い始めていないアカウントでは、バケットを作れずにデプロイが止まります。
エラーに「Please enable R2 through the Cloudflare Dashboard」と出たら、この手順を済ませてからやり直してください。
:::

### Analytics Engine

Analytics Engineは、部屋で起きたこと（入った・出た・削除したなど）の記録の置き場です（→ [部屋の記録](/operate/#部屋の記録)）。
使い始めていないアカウントでは、Workerをデプロイできません。

1. ダッシュボードで、`https://dash.cloudflare.com/<アカウントID>/workers/analytics-engine`を開きます。アカウントIDは、ダッシュボードのURLの`dash.cloudflare.com/`のすぐあとにある英数字です。
2. 空のデータセットを作る画面が出たら、**Dataset Name**に`udonarium_axe_rooms`、**Dataset Binding**に`METRICS`を入れて作ります。部屋のサーバーが書くデータセットと同じ名前です。

::: warning 使い始めていないとデプロイが失敗します
エラーに「You need to enable Analytics Engine」（`code: 10089`）と出たら、この手順を済ませてからやり直してください。
初めてのデプロイがここで止まったときは、その前にR2のバケット（「<Workerの名前>-assets」）だけが作られています。
Workerがまだ無いので、やり直すと同じ名前のバケットを作ろうとして止まります。
中身が空なのを確かめて、そのバケットを消してからやり直してください。
:::

## 5. デプロイする

```sh
git clone https://github.com/Xelltis/udonarium_axe_backend.git
cd udonarium_axe_backend/apps/cloudflare
npm ci
npx wrangler login
npx wrangler deploy --name my-udonarium-skyway \
  --var ACCESS_CONTROL_ALLOW_ORIGIN:https://axe.example.com
```

- `--name`でWorkerの名前を決めます。WorkerのURLは`https://<この名前>.<アカウントのサブドメイン>.workers.dev`になります。
- `--var`で、手順1で控えたAxeのOriginを入れます。2つ以上あるときはカンマで区切ります。
- 最後に出るURLを控えます。これが、トークン発行サーバーのURLです。

## 6. SkyWayの2つを入れる

手順2で控えたアプリケーションIDとシークレットキーを、Workerのシークレットとして入れます。
シークレットは、デプロイし直しても残ります。

```sh
npx wrangler secret put SKYWAY_APP_ID --name my-udonarium-skyway
npx wrangler secret put SKYWAY_SECRET --name my-udonarium-skyway
```

コマンドを打つと値を尋ねられるので、それぞれ貼り付けます。
2つはそろえて入れます。
片方だけのときや、入れていないときは、トークンを頼まれると`500 CONFIG_INVALID`を返します。

ロビーの数とトークンの有効期間を変えるときは、`SKYWAY_UDONARIUM_LOBBY_SIZE`と`SKYWAY_TOKEN_TTL_SECONDS`も同じように入れます（→ [設定項目](/skyway/configuration)）。

## 7. 動いているか確かめる

AxeのOriginを付けて、`/v1/status`を開きます。

```sh
curl -H 'Origin: https://axe.example.com' https://my-udonarium-skyway.example.workers.dev/v1/status
```

`OK`と返れば、トークンを発行できます。
`{"error":{"code":"CONFIG_INVALID",…}}`が返るときは、手順6の2つが入っていません。
`ORIGIN_FORBIDDEN`が返るときは、手順5の`--var`のOriginと、`curl`に付けたOriginが違います。

## 8. Axeにつなぐ

最後に、Axeの設定のファイルを書き換えて、Axeとトークン発行サーバーをつなぎます。
書き換えるのは、Axeを配信している場所（`index.html`のあるフォルダ）の中の、`assets/config.json`です。

```text
（Axeの配信先）
 ├─ index.html
 └─ assets/
     └─ config.json   ← これ
```

このファイルを開き、`backend.url`に手順5で控えたURLを書きます。

```json
{
  "backend": {
    "url": "https://my-udonarium-skyway.example.workers.dev"
  }
}
```

`transport`の行は書かないか、`"skyway"`にします。

`config.json`はテキストエディターで書きます。
WordやGoogleドキュメントのような文書の作成ソフトは、見えない書式を混ぜるので使えません。
[Visual Studio Code](https://code.visualstudio.com/)のようなプログラム向けのエディターがあれば、それがいちばん確実です。
パソコンに最初から入っているものでも、次のようにすれば書けます。

- Windowsでは、ファイルを右クリックして**プログラムから開く**→**メモ帳**を選びます。
- Macでは、**テキストエディット**で開きます。先にメニューの**編集**→**自動置換**で、**スマート引用符**のチェックを外します。入れたままだと、打った`"`が`“`や`”`に置き換わり、Axeが設定を読めなくなります。

書き換えた`config.json`を配信先に置き直したら、Axeを開き、部屋を作ります。
ほかのブラウザ（または別の人）から同じ部屋に入れれば、完成です。
`config.json`のほかの項目は、[Axeの設定](/guide/client-config)にあります。
つながらないときは、[SkyWay版で困ったとき](/skyway/troubleshooting)を見てください。

## 置いたあと

- 新しい版が出たら：[新しい版にする](/operate/update)
- 設定を変えたい：[設定項目](/skyway/configuration)
- うまくいかない：[困ったとき](/skyway/troubleshooting)
- 身内の外にも開く：[運営する](/operate/)
