# Raft 自部署（dell3）

本目录是 Equality-Machine fork 自己加的内容，上游 `botiverse/raft-source` 没有。我们在 dell3（`192.168.101.41`）上跑一套 Raft，地址是 **https://raft.efflora-ai.com**，只有公司内网能打开。

## 改代码后怎么上线

1. 照常改代码，给 `main` 提 PR。
2. PR 上会跑 **Self-host CI**（`.github/workflows/selfhost-ci.yml`）：用 dell3 上同一个 `deploy.sh`，在 GitHub 的机器上从零部署一遍。两个镜像都要构建成功，数据库迁移、RisingWave 初始化都要跑通，最后经过 Traefik 访问能拿到 200。
3. 合并到 `main` 以后，dell3 上的定时任务每 2 分钟检查一次 `main`。发现有新提交，就构建、迁移，然后换上新容器，一般 5–15 分钟能上线。
4. 部署失败时旧版本会继续服务。如果新容器已经换上去了，会自动回滚到上一版镜像。失败的那个提交不会自动重试，推一个修复提交即可。

部署状态在 dell3 上查看：

```bash
cat /data/raft/state/status.json          # 当前状态：building / migrating / risingwave / switching / success / failed
tail -f /data/raft/state/logs/latest.log  # 最近一次部署的完整日志
cat /data/raft/state/logs/autodeploy.log  # 每次检测和部署的记录
```

## 同步上游新版本

上游每次发布都是一整个快照提交。在本地仓库里执行：

```bash
git fetch upstream && git checkout main && git merge upstream/main
git push origin main      # 推上去后 CI 会跑，dell3 也会自动部署
```

上游文件里我们改过的地方都带 `This fork` 注释（见下面「内部定制」），合并冲突时用 `git grep -n "This fork"` 核对每一处都还在。另外 `.github/workflows/close-external-prs.yml` 的 `if` 条件也改过，让它只在上游仓库里关 PR，不然它会把我们自己的 PR 也关掉。合并时如果这个文件冲突，保留我们这一行。

## 组成

| 组件 | 说明 |
|---|---|
| `traefik` | 监听 80/443 端口。Let's Encrypt 证书通过阿里云 DNS 验证自动申请和续期（RAM 子账号 `efflora-raft-dns01`，只能改 `efflora-ai.com` 的解析记录） |
| `server` | 上游的 `packages/server/Dockerfile`，在 dell3 上构建 |
| `web` | 上游的 `packages/web/Dockerfile`，在 dell3 上构建 |
| `postgres` | Postgres 17，开了逻辑复制，给 RisingWave 同步数据用 |
| `risingwave` | 算未读数和收件箱的物化视图，用 raftdev 固定的那个镜像版本 |
| `redis` | Redis 7，只在容器网络里，不开端口。必须有：server 要在 Redis 里登记每台电脑的连接归哪个进程，没有 Redis 时电脑连上来会被断开（`replica_registration_failed`），一直显示离线 |

dell3 上的目录：

| 路径 | 内容 |
|---|---|
| `/data/raft/src` | 部署用的代码，停在当前部署的提交上，别在这里改代码 |
| `/data/raft/raft.env` | compose 用的配置：域名、Postgres 密码、DNS 钥匙；可选的告警地址和备份选项（见「备份和告警」） |
| `/data/raft/server.env` | server 进程用的密钥和配置：JWT、三把加密 key（见下）、飞书等 |
| `/data/raft/state` | 部署状态和日志 |
| `/data/raft/backups` | 每晚 04:30（北京时间）的 Postgres 备份和附件打包，保留 14 天 |

两个 env 文件只存在 dell3 上，不进 git。`server.env` 里有三把加密 key，丢了哪把，对应的数据就解不开了，要另外备份一份：

- `SLOCK_PROVIDER_CREDENTIAL_KEY`：Agent 的模型 API key。
- `SLOCK_MCP_CREDENTIAL_KEY`：Apps 里 MCP Server 的凭证。没有它，保存 MCP 凭证会报 `managed_mcp_credential_key_missing`。
- `RAFT_APP_WEBHOOK_ENCRYPTION_KEY`：App Webhook 的签名密钥。

`install.sh` 新生成 `server.env` 时三把都会生成。之前装的 `server.env` 不会被覆盖（再跑 `install.sh` 只会提示缺了哪把），要手动补上，然后重建 server：

```bash
grep -q '^SLOCK_MCP_CREDENTIAL_KEY=' /data/raft/server.env || echo "SLOCK_MCP_CREDENTIAL_KEY=$(openssl rand -base64 32)" >> /data/raft/server.env
grep -q '^RAFT_APP_WEBHOOK_ENCRYPTION_KEY=' /data/raft/server.env || echo "RAFT_APP_WEBHOOK_ENCRYPTION_KEY=$(openssl rand -base64 32)" >> /data/raft/server.env
```

隐私模式（`RAFT_PRIVACY_MODE`，不给 Raft 官方发遥测、trace、版本检查，不加载官方托管的图标）由 `compose.yaml` 直接设成 `on`，`server.env` 里漏了也不会关。确实要改，写在 `raft.env` 里。

## 常用操作（在 dell3 上，用 dell3 用户）

```bash
cd /data/raft/src/selfhost
export RAFT_IMAGE_TAG=$(cat /data/raft/state/deployed_tag) RW_IMAGE=$(docker inspect -f '{{.Config.Image}}' raft-risingwave-1)
alias rc='docker compose --env-file /data/raft/raft.env'
rc ps                                   # 看各容器状态
rc logs -f server                       # server 日志
rc logs server | grep -A8 'DEV EMAIL'   # 没配邮件服务，注册验证和邀请链接都在这里
bash /data/raft/src/selfhost/bin/deploy.sh                # 手动重新部署当前提交
RW_REBUILD=1 bash /data/raft/src/selfhost/bin/deploy.sh   # 强制重建 RisingWave（未读数或 Activity 不对时用）
rm /data/raft/state/failed_sha          # 让定时任务重试上次失败的提交
```

暂停自动部署：`crontab -e`，注释掉 `raft-selfhost` 那几行。

## 备份和告警

`/data/raft/bin/backup.sh` 每晚 04:30（北京时间）由 cron 运行，日志在 `/data/raft/state/logs/backup.log`，备份文件只有 `dell3` 用户能读：

- `slock-YYYY-MM-DD.dump`：整个 Postgres（`pg_dump -Fc`）。dump 是空的就算失败，不会覆盖之前的好备份。
- `uploads-YYYY-MM-DD.tar.gz`：附件卷 `raft_uploads`。用一个临时容器只读挂载这个卷来打包（默认用本机已有的 `redis:7-alpine` 镜像）。
- 两种文件都保留 14 天。RisingWave 不用备份，部署时能从 Postgres 重建。

可选设置写在 `/data/raft/raft.env`（cron 不带环境变量，脚本从这里读，不会 `source` 它）：

| 变量 | 作用 |
|---|---|
| `BACKUP_INCLUDE_UPLOADS=0` | 不打包附件 |
| `RAFT_UPLOADS_VOLUME=...` | 附件卷不叫 `raft_uploads` 时填实际的名字 |
| `BACKUP_OFFSITE_RSYNC=user@nas:/backup/raft/` | 备份完再 `rsync -az` 一份到别处。`dell3` 用户要能免密 ssh 过去。不带 `--delete`，对面自己清理旧文件 |
| `ALERT_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/...` | 飞书群机器人的 Webhook 地址。备份失败、自动部署失败（每个提交只报一次）时往群里发一行，部署恢复后也发一行 |

飞书群机器人：在群设置里添加「自定义机器人」，复制 Webhook 地址。安全设置选「自定义关键词」填 `Raft`（每条告警都以 `[Raft]` 开头），或者不设；**不要选「签名校验」**，脚本不签名，消息会被拒。

恢复：

```bash
docker exec -i raft-postgres-1 pg_restore -U postgres -d slock --clean < /data/raft/backups/slock-YYYY-MM-DD.dump
rc stop server   # 先停 server，再恢复附件
docker run --rm -v raft_uploads:/data -v /data/raft/backups:/backup:ro redis:7-alpine \
  tar -xzf /backup/uploads-YYYY-MM-DD.tar.gz -C /data
rc up -d server
```

## 访问不了？（电脑开着 Clash 的 TUN 模式）

内网直连时（`raft.efflora-ai.com` 解析到 `192.168.101.41`），如果电脑上的 Clash（Clash Verge 等）开了 TUN + fake-ip，或者代理模式停在「全局」（全局模式会忽略所有规则，把流量送往海外节点），就会打不开。

1. 先把代理模式改成「规则」，不要用「全局」。
2. 在规则最前面加一条直连规则（Clash Verge 里在「订阅 → 全局扩展覆写配置（Merge）」）：

```yaml
prepend-rules:
  - DOMAIN,raft.efflora-ai.com,DIRECT
```

保存后重新应用配置。

## 公网隧道入口（frp + 阿里云 NLB）

为了在不暴露办公室公网 IP 的前提下支持外网访问，Traefik 额外提供了一个只绑本机回环的入口 `127.0.0.1:10443`（`websecure_public`）：

- 阿里云公网 NLB（开启 Proxy Protocol v2）将公网 443 经由云端 `frps` → dell3 `frpc` 透传到 `127.0.0.1:10443`，TLS 仍在 dell3 的 Traefik 终结，证书私钥不离开机房。
- `websecure_public` 开放页面、`/api`、`/socket.io`、`/share`、`/oidc`、健康检查，以及带密钥鉴权的电脑/Agent 接入路径（`/daemon`、`/internal/computer`、`/internal/agent-api`、`/internal/agent/`、`/internal/machine/`），以支持成员电脑通过公网挂载 `raft-computer`；其余 `/internal/*` 运维与托管控制路径直接返回 404；内网 `:443` 路由保持不变。
- Traefik 从 Proxy Protocol v2 解析真实客户端 IP 并写入 `X-Forwarded-For`（不信任外部传入的 `X-Forwarded-For`），保证 Raft 登录限流按真实访客 IP 生效。
- `setup-agent-host.sh` 已将回环端口 `10443` 加入 `BLOCKED_LOOPBACK_PORTS`，防止 `raft-agent` 伪造 Proxy Protocol 头；公网开放前同时用 `BLOCKED_LAN_CIDRS=192.168.0.0/16` 封禁 Agent 访问办公室局域网。

## 飞书登录

配好飞书以后，**飞书是唯一的登录方式**：登录页只有「使用 飞书 继续」一个按钮。邮箱密码登录、注册、找回密码、通行密钥（passkey）在页面上都不出现，服务端也会拒绝（`password_sign_in_off`）。确实需要临时打开时，在 `server.env` 里加 `PASSWORD_LOGIN=on`，再重建 server。

- **第一次用飞书登录**：不会马上开账号，而是给管理员提交一份申请，登录页显示「已提交申请，等管理员批准」。管理员批准后，这个人再用飞书登录一次，账号才建出来。管理员也可以提前填好对方的飞书邮箱（预先放行），这样对方第一次登录就直接开账号。详见下面「飞书登录要管理员批准」。
- **账号邮箱**：取飞书通讯录里的企业邮箱；没有企业邮箱就取普通邮箱。之后再登录，都按飞书的 union_id 认人。
- **飞书没给邮箱**：账号照样建，邮箱填一个占位地址 `<union_id>@feishu.invalid`，这个地址收不到邮件。原因可能是这个人在飞书里没有邮箱，也可能是应用只开了「应用身份」的邮箱权限，没开「用户身份」的。这种人没法按邮箱预先放行，只能等他登录一次提交申请，再由管理员批准。server 日志里会记一行 `[feishu] user_info has no email`，列出飞书返回了哪些字段。
- **飞书邮箱和某个已有账号相同**：不会自动绑定，也不会让人输那个账号的密码。登录页显示「已有账号在使用你的飞书邮箱，请联系管理员处理」。管理员要把飞书接到那个账号上时，临时在 `server.env` 里加 `PASSWORD_LOGIN=on` 并重建 server，用那个账号的密码登录，在「设置 → 账号 → 已连接的账号」里连接飞书，然后把 `PASSWORD_LOGIN=on` 去掉再重建。
- **能进来的人**：先要在飞书应用的「可用范围」里（飞书会拒绝范围外的人），再要管理员批准或预先放行。批准后的人登录时自动进工作区（见「登录后自动进工作区」）。整个部署最多 100 个人类账号（本 fork 把上游的 5 调高了），代码里会拦。

在飞书开放平台建应用，只需要做一次：

1. 打开 [开发者后台](https://open.feishu.cn/app)，创建一个企业自建应用。
2. 在「安全设置 → 重定向 URL」里，添加 `https://raft.efflora-ai.com/api/auth/feishu/callback`。
3. 在「权限管理」里开通「获取用户邮箱信息」（`contact:user.email:readonly`），**要勾「用户身份」**。只勾「应用身份」时，登录拿不到邮箱，账号会用占位地址。
   - 如果公司用飞书邮箱，再开通「获取用户受雇信息」（`contact:user.employee:readonly`）。
   - 然后在 `server.env` 里加一行 `FEISHU_OAUTH_SCOPE=contact:user.email:readonly contact:user.employee:readonly`。
4. 在「版本管理与发布」里发布一个版本。可用范围选要用 Raft 的人；不在可用范围里的人登录会被飞书拒绝。
5. 在 dell3 的 `/data/raft/server.env` 里填上 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。
   - `FEISHU_TENANT_KEY`：填公司飞书的 tenant_key，填了以后只放行本公司的飞书账号。内部版（`RAFT_INTERNAL=on`）**一定要填**，不然别的公司的飞书账号也能提交申请。没填时 server 启动会打一段 `!!!` 包住的警告；再加 `FEISHU_REQUIRE_TENANT_KEY=on`，没填就拒绝所有飞书登录。
   - `FEISHU_AUTO_APPROVE=on`（可选，需同时配置 `FEISHU_TENANT_KEY`）：只要是本公司飞书成员（通过 `FEISHU_TENANT_KEY` 与飞书应用可用范围校验），第一次登录即自动批准建号并加入 `AUTO_JOIN_SERVER_SLUG` 工作区，无需管理员逐个点批准；若未设置 `FEISHU_TENANT_KEY` 该开关不生效；曾被管理员显式拒绝或移出工作区的成员仍不会自动放行。
   - `FEISHU_BOT_NOTIFICATIONS=on`（可选）：用飞书机器人发通知卡片，见下面「飞书机器人通知」。
   - 填完后重建 server 容器：先执行上面「常用操作」里的 `export` 和 `alias`，再运行 `rc up -d --no-deps server`。

没配 `FEISHU_APP_ID` 时，登录页不显示飞书按钮，其他都不受影响。

## 登录后自动进工作区

在 `server.env` 里设置 `AUTO_JOIN_SERVER_SLUG=efflora`，然后重建 server。之后每个人每次登录：

- 如果还不是这个工作区的成员，会被自动加为普通成员（member），不需要邀请。
- 从首页登录的人直接进入这个工作区。只在一个工作区里的人，打开首页也直接进入它。
- 被管理员移出过的人不会被自动加回来。要加回来，管理员在「设置 → 管理 → 成员申请」里找到这个人，点「重新加入」（`POST /api/servers/<id>/feishu-admissions/<union_id>/rejoin`）。
- 被移出工作区的人会立刻在所有设备上退出登录（所有会话作废、连接断开）。
- 整个部署最多 100 个人（本 fork 把上游的 5 调高了）。到了 100 人以后，新登录的人照样能登录，但进不了工作区；server 日志里会记一行 `[auto-join] ... user limit`。

能自动进来的人，是飞书应用「可用范围」里、并且经管理员批准或预先放行、开了账号的人。

## 飞书机器人通知

`server.env` 里加 `FEISHU_BOT_NOTIFICATIONS=on`（还要有 `RAFT_INTERNAL=on`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`，`APP_URL` 要填 `https://raft.efflora-ai.com`），重建 server 后：

- 有人提交加入申请时，工作区的所有者和管理员会收到一张飞书卡片，点开去处理申请。同一个人反复登录，12 小时内只提醒一次。
- 申请被批准、被拒绝，或者被「重新加入」时，申请人收到一张卡片。
- 平时的通知（私信、@ 你、你关注的频道等，按各人的通知设置）也会发一张卡片，点「在 Raft 中查看」打开那条消息。这个人正在电脑上用 Raft（桌面端或浏览器里最近 3 分钟有操作）时不发。

飞书开放平台上，这个应用要做两件事：在「添加应用能力」里加上「机器人」；在「权限管理」里开通「以应用的身份发消息」（`im:message:send_as_bot`），然后发布新版本。只有在应用「可用范围」里的人能收到卡片。发不出去不影响其他通知，server 日志里会记 `[Notifications] Feishu card not sent` 或 `[feishu-bot]`。

## 审计日志

内部版的「设置 → 管理」最下面有「审计日志」，所有者和管理员能看：谁批准、拒绝了加入申请，谁预先放行了哪个邮箱，谁把人移出或重新加回，角色变更等。可以按类别筛选，一次显示 50 条，点「加载更多」往前翻。

## 在 dell3 上跑 Agent

efflora 工作区的 Agent 都跑在 dell3 上，dell3 就是这个工作区的「电脑」（Raft Computer）。成员不用连自己的电脑；想把自己的电脑也接进来，可以再接，需要管理员批准。

Agent 在电脑上能执行任意命令，所以它跑在单独的用户 `raft-agent` 下，不用部署用的 `dell3` 用户（`dell3` 在 docker 组里，相当于 root）。具体限制：

- `raft-agent` 没有 sudo，也不在 docker 组。
- `/data/raft` 里的配置和数据库备份，`raft-agent` 读不到。
- 防火墙只拦 `raft-agent` 自己发起的连接：
  - 拦：容器和集群网段（10/8、172.16/12）；链路本地地址 169.254/16（云服务器的元数据服务在这里）；运营商级 NAT 地址 100.64/10；本机的 Postgres、RisingWave、containerd、Clash 等端口（IPv4 和 IPv6 的回环地址都拦，IPv6 要有 `ip6tables`）。
  - 可选：`BLOCKED_LAN_CIDRS=192.168.0.0/16` 连办公室局域网也拦。默认不拦，因为 dell3 本身在 `192.168.101.0/24`，Agent 可能要用局域网里的 DNS 或代理。设了以后，`/etc/resolv.conf` 里落在这些网段的 DNS 服务器仍然放行 53 端口。
  - 不拦：Raft 本身（127.0.0.1:443）和外网（dell3 的 Clash fake-ip 用的 198.18/15 也不拦）。
  - 如果 dell3 上有地址落在 100.64/10（比如装了 Tailscale，或 Clash 的 TUN 用了这个段），拦了以后 `raft-agent` 就到不了那里，脚本会打一行警告。
- 它所有进程合计最多用 16G 内存、16 个核、2048 个进程（`AGENT_TASKS_MAX`）。

这些都由 `selfhost/bin/setup-agent-host.sh` 设置。用 root 执行一次即可，重复执行也没问题；**脚本改了以后要在 dell3 上用 root 再跑一次**，自动部署不会替你跑（`sudo bash /data/raft/src/selfhost/bin/setup-agent-host.sh`，要拦局域网就在前面加 `BLOCKED_LAN_CIDRS=...`）。它还会在 `/etc/hosts` 里把 `raft.efflora-ai.com` 指向 127.0.0.1，因为 dell3 自己的 Clash 会把这个域名解析成一个连不上的假地址。

装电脑（以 `raft-agent` 身份执行，只需一次）：

1. 安装：`curl -fsSL https://cdn.raft.build/computer/install.sh | sh`。
   - dell3 出境很慢，下载会超时。可以从 Mac 开一条反向隧道借用 Mac 的代理：`ssh -N -R 127.0.0.1:18897:127.0.0.1:7897 dell3@<dell3>`。
   - 安装时给命令加上 `HTTPS_PROXY=http://127.0.0.1:18897 NO_PROXY=raft.efflora-ai.com,localhost,127.0.0.1`。
2. 连接：`raft-computer setup /efflora --server-url https://raft.efflora-ai.com --device-code --no-start --yes`。
   - 命令会打印一个验证码。
   - 工作区所有者打开 `https://raft.efflora-ai.com/login/device`，输入验证码，选 /efflora 并批准。10 分钟内有效。
3. 常驻：
   1. 把 `selfhost/agent-host/raft-computer.service` 放到 `~raft-agent/.config/systemd/user/`。
   2. 执行 `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user enable --now raft-computer`。
   - 用 `sudo -u raft-agent` 切过去时，要带上 `XDG_RUNTIME_DIR`。
   - `setup-agent-host.sh` 已开启 linger，开机后不用登录也会启动。

创建 Agent：

- 只有所有者和管理员能创建 Agent。
- 创建时选电脑 dell3。免费版不能把 Agent 换到别的电脑。
- 最省事的运行方式是「Built-in」：选一个模型服务商，填它的 API Key。
- 用 Claude Code、Codex 之类，要先在 dell3 上以 `raft-agent` 身份安装并登录。

## 中文搜索

内部版的消息搜索用 jieba 的搜索模式给消息建索引（`packages/server/src/services/searchTokenizer.ts`）：一个复合词连同它里面的词一起存，搜「财务」能搜到写着「财务报告」的消息。上游只存整词，所以搜不到。

新发和编辑过的消息自动用新索引。之前存的消息要跑一次回填（在 dell3 上，用 dell3 用户，命令和「常用操作」一样先 `export`、`alias`）：

```bash
cd /data/raft/src/selfhost
rc run --rm --no-deps -T -v "$PWD/scripts:/selfhost:ro" server \
  node --import @oxc-node/core/register /selfhost/backfill-search-text.mjs --dry-run   # 先看会改多少条
rc run --rm --no-deps -T -v "$PWD/scripts:/selfhost:ro" server \
  node --import @oxc-node/core/register /selfhost/backfill-search-text.mjs
```

- 按消息 id 分批处理（`--batch-size`，默认 500），可以随时中断，重跑也没关系：已经更新过的消息会跳过。
- 只改按旧方式生成的索引文本。别的来源写的文本（外部消息的原文、撤回消息的空文本）和已删除的消息都不动。
- 每改一条消息，RisingWave 都会通过 CDC 收到一次更新。消息很多时可以加 `--pause-ms 200`，让每批之间停一下。
- `RAFT_INTERNAL` 关着时脚本什么都不做。

## Apps 的 MCP 和 Webhook

Apps 里的 MCP Server 凭证和 App Webhook 的签名密钥要用 `server.env` 里的 `SLOCK_MCP_CREDENTIAL_KEY` 和 `RAFT_APP_WEBHOOK_ENCRYPTION_KEY` 加密（见「组成」）。

### 内网主机白名单

为了防 SSRF，Raft 不会去连私有地址：MCP Server、App Webhook、Agent 收件箱推送、App 链接预览都只能连公网 HTTPS 地址。公司内网的服务要放行时，在 `server.env` 里列出来，然后重建 server：

```
RAFT_INTERNAL_ALLOWED_HOSTS=mcp.corp.example,10.20.0.15
```

- 逗号分隔的主机名或 IP，按原样精确匹配，不区分大小写。不支持通配符、端口和网段。
- 列出的主机名可以解析到私有地址，也可以是 `*.internal`、`*.local` 这样的名字。列出的 IP 本身可以直接连。
- 不管列不列，回环（127/8、::1）、链路本地（169.254/16，元数据服务）、组播、保留地址，以及能绕到这些地址的 IPv6 形式（NAT64、6to4）都不放行，`localhost` 也不行。写了这些会被忽略，server 启动时日志里会说明。
- 只在 `RAFT_INTERNAL=on` 时生效，默认是空的，什么都不放行。
- 列出的地址仍然要用 HTTPS，并且证书要能验证。
- 如果公网的 MCP 地址在 server 容器里被 Clash fake-ip 解析成了 `198.18.x.x`，也会被当成私有地址拦下。这种情况下可以把那个主机名加进来，或者让 Clash 不接管容器的 DNS。

## 内部定制（RAFT_INTERNAL）

这套 Raft 只给公司内部用，在上游的基础上做了定制。方案见 PR-A 到 PR-F 的说明，原则是**关入口，不删内核**：上游每 1–2 周发一次整仓快照，硬删的话每次合并都要重修编译。

- **开关**：`compose.yaml` 给 server 设了 `RAFT_INTERNAL=on`。在 `raft.env` 里写 `RAFT_INTERNAL=off` 就回到上游的行为。服务端的判断在 `packages/server/src/config/raftInternal.ts`；网页从 `/api/public/client-config` 的 `raftInternal` 字段读，见 `packages/web/src/store/raftInternal.ts`。
- **标注**：fork 改过的每一处上游代码都带 `This fork` 注释。合并上游时 `git grep -n "This fork"` 就能找到所有改动点。
- **数据库**：fork 自己的数据改动不加 drizzle 迁移（上游编号还在涨，迟早撞号），而是放在 `scripts/fork-steps/*.sql`。`migrate.mjs` 跑完上游的迁移后按文件名顺序执行它们，每次部署都跑，所以每一步都要能重复执行。
- **多语言词条**：删掉的界面留下的词条不删，免得每次改 9 个语言文件。
- **整块删掉的模块**：连同它的测试和 `packages/web/scripts/module-shape-baseline` 里的基线一起删。

### 套餐和计费

没有订阅、付费和免费版的限制。

- **数据**：`scripts/fork-steps/10-servers-founder-plan.sql` 每次部署都把所有服务器设成 `founder` 档。这是厂商自用的内部档，没有任何限制：历史记录不限（人和 Agent 都能看到 30 天以前的消息）、没有每月上传额度、单个文件最大 200MB、Agent 可以迁移到别的电脑、频道不会被冻结、Pro 主题可以用。`founder` 的优先级高于订阅、AppSumo 和预付，不会被它们覆盖。
- **服务端**：Stripe 和 AppSumo 的 webhook、AppSumo 兑换、席位申请，以及 `/api/billing` 下除了 `GET /subscription`、`GET /pricing` 以外的所有路由，都按没挂载处理，返回和不存在的地址一样的 404（`packages/server/src/middleware/hiddenInRaftInternal.ts`）。留下的这两个是只读接口，网页在计费以外的地方也会读。降级、预付到期、订阅同步、频道冻结、Stripe webhook 清理这几个后台任务，以及 AppSumo 对账、席位申请过期这两个 worker 都不再启动。新服务器引导里没有 Pro 那一步。
- **网页**：「方案与计费」页整个删掉了，指向它的链接会打开「账号」页。AppSumo 兑换页和 App 的升级链接（`/servers/:id/upgrade`）也删了。升级弹窗和席位弹窗不再挂载。
- **保留的**：`components/billing/*` 里其他代码还在引用的组件（加席位、服务器升级弹窗等）、历史记录被隐藏的提示、各处的升级按钮都留着。设成 `founder` 后它们不会出现，删掉的话改动会扩散到几十个上游文件。计费相关的表、列和 `planService.ts`（里面有全服务端在用的锁）也不动。
- **验证**：`SELECT plan FROM servers` 应该全是 `founder`。

### 只有一个服务器

整个部署只有 `AUTO_JOIN_SERVER_SLUG` 指定的 efflora 一个服务器：

- **不能建服务器**：`POST /api/servers` 和频道里“建一个服务器再连接”都返回 403 `server_create_off`。服务器选择页没有「建立新服务器」；一个服务器都不在的人（比如被移出的人）看到的是「请联系管理员」。
- **不能删除或离开 efflora**：服务端返回 403 `internal_server_permanent`，设置里的「危险区」整块隐藏。管理员仍然可以移除成员。
- **没有社群**：「加入社群」「加入中文社群」和 `/community/chinese` 页已经整块删掉（不受开关影响）；`POST /api/servers/join-community` 返回 404。
- **服务器菜单**里除了 efflora 本身，只剩「邀请真人成员」（有邀请权限时），没有「切换或建立服务器」；`/servers` 选择页也不再有。
- **频道不能分享到服务器外**：邀请外部人员、连接其他服务器、接受跨服务器邀请都返回 404 `single_server_only`；建频道没有「外部」选项，成员面板没有「邀请外部人员」，设置里没有孤立的跨服务器频道一节。`/api/external-invites`、`/api/server-connect-requests` 不再挂载，Agent 也不能发 `channel:invite_external` 卡片。

`RAFT_INTERNAL=off` 时以上都恢复成上游的行为（社群模块除外，它已经删了）。

### 飞书登录要管理员批准

谁能开账号由管理员决定，用的是「申请—审批」加「按邮箱预先放行」：

- **申请**：没开过账号的人用飞书登录，服务端不建账号，只记一份申请（飞书的 union_id、open_id、名字、邮箱），登录页显示「已提交申请，等管理员批准」。再登录一次只会刷新这份申请。
- **审批**：工作区的所有者和管理员在服务器菜单的「添加成员」（成员页同名按钮，或「设置 → 管理 → 成员申请」）里看到申请，点「批准」或「拒绝」。批准后对方再用飞书登录一次，账号建出来，并按 `AUTO_JOIN_SERVER_SLUG` 进工作区。被拒绝的人登录时会看到「管理员没有批准你的申请」。已批准但还没开账号的，可以「撤销批准」。
- **预先放行**：在同一个面板里填对方的飞书邮箱（不分大小写）。对方第一次用飞书登录，邮箱对得上就直接开账号，申请记录里标「预先放行」。一个邮箱只放行第一个用它登录的飞书账号；已经被拒绝的人不会因为预先放行进来，要在他的申请上点「批准」。
- **已有账号**：开关打开前已经有的账号都算已批准，照常登录。
- **人数上限**：部署满 100 人时，「批准」和「预先放行」都会被拒绝，并提示联系邮箱。
- **其他登录方式**：内部版只认飞书。别的社交账号（Google、GitHub、Apple）没开过账号时一律拒绝；邮箱注册接口（`/api/auth/register`）拒绝；App 借网页登录的交接（`/api/auth/app-login`、`/login/app`、它的再次验证页）不挂载。
- **网页上去掉的**：没有密码的账号（飞书开的都是）在设置里看不到「设置密码」、通行密钥和两步验证（这些都要先有密码）；「已登录的设备」里的「用邮件重设密码」，`?reset=` 重设密码页，以及「待处理邀请」「邀请链接」两块。「已连接的账号」只在 `PASSWORD_LOGIN=on` 时出现，给管理员接飞书用。
- **服务条款**：内部版不要求同意 raft.build 的服务条款和隐私政策，登录时没有同意这一步，登录页底部换成「Powered by Raft Community Edition」署名，「设置 → 关于」里也有。

数据在 fork 自己的两张表里：`fork_feishu_admissions`（申请，一人一行）和 `fork_feishu_preallowed_emails`（预先放行的邮箱），由 `selfhost/scripts/fork-steps/20-feishu-admissions.sql` 建。代码：服务端 `services/feishuAdmission.ts`（拦在 `userService.findExistingSocialLoginUser` 和 `createSocialUser` 里）、`routes/feishuAdmissions.ts`（`/api/servers/:id/feishu-admissions`，只给所有者和管理员，只对自动加入的那个工作区）；网页 `components/settings/FeishuAdmissionsPanel.tsx`。

### 官方云服务的入口

只对官方云服务有用的入口都关掉了。隐私模式（`RAFT_PRIVACY_MODE=on`）本来就挡住了遥测、trace 和电脑版本检查，这里处理的是剩下的界面入口和发往厂商的请求。

- **App 下载**：`/api/desktop-download`（从 hands.build 和 GitHub 取安装包）和 `/api/mobile-download` 不挂载。设置 → 关于里的桌面版和手机 App 两块、帮助菜单的「获取 App」、侧栏帮助按钮上的提示小红点、`/download` 页（跳回首页）、「在 App 中打开」横幅、添加电脑时先推荐桌面版的那一步，都去掉了。
- **给厂商的反馈**：`/api/product-feedback` 不挂载。帮助菜单和设置侧栏的「反馈」去掉；直接打开 `/settings/feedback` 会落到「账号」页；也不再去读反馈的未读数。
- **更新说明**：`/api/release-notes` 不挂载，设置侧栏的入口去掉。
- **文档**：帮助菜单和设置侧栏指向 docs.raft.build 的入口去掉（暂时没有内部文档站）。
- **RaftBench**：`/api/raftbench` 不挂载，侧栏入口去掉。
- **微信助理**：`/api/servers/:id/assistant/wechat` 不挂载，助理设置里不再出现微信。
- **邮件**：
  - Raft 自己的新手引导邮件和「下载手机 App」邮件，由 `compose.yaml` 设成 `ONBOARDING_EMAIL_JOURNEY_MODE=disabled`、`MOBILE_APP_EMAIL_JOURNEY_MODE=disabled`。要打开，在 `raft.env` 里写这两个变量（`dry_run`、`allowlist` 或 `all`）。
  - Newsletter 只有同时配了 `RESEND_API_KEY` 和 `RESEND_NEWSLETTER_SEGMENT_ID` 才会同步，我们没配，所以不会发。
  - App 上架审核的通知邮件以前默认发给厂商（`august@botiverse.dev`），现在默认谁都不发。要通知自己的管理员，在 `server.env` 里设 `APP_REVIEW_NOTIFICATION_RECIPIENTS=a@example.com,b@example.com`。
- **没动的**：Apps 页和里面的 MCP 应用模板都留着。这些模板连的是 Notion、Linear、Google 等第三方自己的 MCP 服务，不经过 Raft 的服务器，内部也能用。托管 Agent、语音听写（holt）、FCM 推送没配置时本来就是关的。

上面这些路由在 `RAFT_INTERNAL=on` 时都按「没有这个路径」回 404（`packages/server/src/middleware/hiddenInRaftInternal.ts`），关掉开关就和上游一样。

## 已知限制

- 整个部署最多 100 个人类账号（本 fork 把上游的 5 调高了），不能开放自助注册。内部版只有管理员批准过的飞书账号能开账号（见「飞书登录要管理员批准」）；第 101 个人加入任何工作区时也会被代码拒绝。
- 单个文件最大 200MB（`founder` 档的上限，见「套餐和计费」）。这里用的是本地存储，没有直传，网页上传都经过 server。上游为 Cloudflare 留的 90MB 余量，内部版已经放开到 200MB；`server.env` 里的 `LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES` 可以调低（字节数，1MB 到 200MB）。上传时整个文件都在 server 内存里，一次最多 10 个文件。
- Artifacts 功能依赖 Cloudflare，这里是关闭的。
- 没有接邮件服务，验证和邀请链接只在 server 日志里，见上面的命令。

## dell3 出网和镜像源

dell3 默认的出网代理 `efflora-task-egress` 的上游已经失效。现在出网走 `ig-clash-tun`（用 dell4 的 clash 订阅），开机时由 systemd 服务 `ig-clash-tun-boot` 自动拉起。这条线路很慢：2026-12 实测只有一个节点能用，约 30KB/s。所以：

- 构建时 `deploy.sh` 会在上游 Dockerfile 每个 node 阶段的 `FROM` 后面插两行，让 corepack/pnpm 走 npmmirror、apt 走阿里云源，速度有几 MB/s。依赖仍然由 lockfile 里的哈希校验。要换镜像源，可以设 `RAFT_NPM_MIRROR` / `RAFT_DEBIAN_MIRROR`；设成空值就完全用上游的源。
- **基础镜像**（`node:<版本>-bookworm-slim`、`nginx:<版本>-alpine`、`postgres:17-alpine`、`redis:7-alpine`、`traefik:v3`、RisingWave）在 dell3 上直接 `docker pull` 非常慢。上游升级这些版本时，部署会卡在拉镜像这一步。这时在一台网络快的机器上（不需要开 Docker Desktop）下载好再传过去：

  ```bash
  brew install crane
  crane pull --platform linux/amd64 node:24.22.3-bookworm-slim node.tar   # 版本号以 Dockerfile 为准
  cat node.tar | ssh dell3@192.168.101.41 docker load
  # RisingWave 是按 digest 固定的，加载后要打成 deploy.sh 用的本地标签：
  crane pull --platform linux/amd64 risingwavelabs/risingwave@sha256:<digest> rw.tar
  cat rw.tar | ssh dell3@192.168.101.41 'docker load && docker tag <load 输出里的镜像名> raft-selfhost/risingwave:<digest 前 12 位>'
  ```

如果 `git fetch` 或构建连不上外网，先检查出网：

```bash
sudo bash /data/intentgen/clash-tun/ig-clash-tun.sh status
```
