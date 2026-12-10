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
| `/data/raft/raft.env` | compose 用的配置：域名、Postgres 密码、DNS 钥匙 |
| `/data/raft/server.env` | server 进程用的密钥：JWT、agent 密钥加密 key |
| `/data/raft/state` | 部署状态和日志 |
| `/data/raft/backups` | 每晚 04:30（北京时间）的 Postgres 备份，保留 14 天 |

两个 env 文件只存在 dell3 上，不进 git。`SLOCK_PROVIDER_CREDENTIAL_KEY` 丢了的话，已保存的 agent API key 就解不开了，要另外备份一份。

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

## 访问不了？（电脑开着 Clash 的 TUN 模式）

`raft.efflora-ai.com` 在公网 DNS 上解析到内网 IP `192.168.101.41`，公司内网直接能打开。但如果电脑上的 Clash（Clash Verge 等）开了 TUN + fake-ip，这个域名会落到兜底规则走海外节点，结果打不开。解决办法是加一条直连规则，放在其他规则前面。Clash Verge 里在「订阅 → 全局扩展覆写配置（Merge）」加：

```yaml
prepend-rules:
  - DOMAIN,raft.efflora-ai.com,DIRECT
```

保存后重新应用配置。

## 飞书登录

配好飞书以后，**飞书是唯一的登录方式**：登录页只有「使用 飞书 继续」一个按钮。邮箱密码登录、注册、找回密码、通行密钥（passkey）在页面上都不出现，服务端也会拒绝（`password_sign_in_off`）。确实需要临时打开时，在 `server.env` 里加 `PASSWORD_LOGIN=on`，再重建 server。

- **第一次用飞书登录**：会新建一个账号。账号邮箱取飞书通讯录里的企业邮箱；没有企业邮箱就取普通邮箱。之后再登录，都按飞书的 union_id 认人。
- **飞书没给邮箱**：账号照样建，邮箱填一个占位地址 `<union_id>@feishu.invalid`，这个地址收不到邮件。原因可能是这个人在飞书里没有邮箱，也可能是应用只开了「应用身份」的邮箱权限，没开「用户身份」的。这种人不能用「按邮箱邀请」加入工作区，要用**邀请链接**。server 日志里会记一行 `[feishu] user_info has no email`，列出飞书返回了哪些字段。
- **飞书邮箱和某个已有账号相同**：要先输一次那个账号的密码，确认后才会把两者绑在一起。因为飞书说明过，通讯录邮箱是管理员导入的，不能单独当登录凭证。
- **飞书登录只确认“你是谁”**：不会让人自动进工作区。进工作区仍然要管理员邀请。整个部署最多 5 个人类账号，这是 License 的限制，代码里会拦。

在飞书开放平台建应用，只需要做一次：

1. 打开 [开发者后台](https://open.feishu.cn/app)，创建一个企业自建应用。
2. 在「安全设置 → 重定向 URL」里，添加 `https://raft.efflora-ai.com/api/auth/feishu/callback`。
3. 在「权限管理」里开通「获取用户邮箱信息」（`contact:user.email:readonly`），**要勾「用户身份」**。只勾「应用身份」时，登录拿不到邮箱，账号会用占位地址。
   - 如果公司用飞书邮箱，再开通「获取用户受雇信息」（`contact:user.employee:readonly`）。
   - 然后在 `server.env` 里加一行 `FEISHU_OAUTH_SCOPE=contact:user.email:readonly contact:user.employee:readonly`。
4. 在「版本管理与发布」里发布一个版本。可用范围选要用 Raft 的人；不在可用范围里的人登录会被飞书拒绝。
5. 在 dell3 的 `/data/raft/server.env` 里填上 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。
   - 可选：`FEISHU_TENANT_KEY`，填了以后只放行本公司的飞书账号。
   - 填完后重建 server 容器：先执行上面「常用操作」里的 `export` 和 `alias`，再运行 `rc up -d --no-deps server`。

没配 `FEISHU_APP_ID` 时，登录页不显示飞书按钮，其他都不受影响。

## 登录后自动进工作区

在 `server.env` 里设置 `AUTO_JOIN_SERVER_SLUG=efflora`，然后重建 server。之后每个人每次登录：

- 如果还不是这个工作区的成员，会被自动加为普通成员（member），不需要邀请。
- 从首页登录的人直接进入这个工作区。只在一个工作区里的人，打开首页也直接进入它。
- 被管理员移出过的人不会被自动加回来，要重新邀请。
- 整个部署最多 5 个人（Raft License 的限制）。到了 5 人以后，新登录的人照样能登录，但进不了工作区；server 日志里会记一行 `[auto-join] ... user limit`。

能登录的人由飞书应用的「可用范围」决定，所以自动加入的范围也是它。

## 在 dell3 上跑 Agent

efflora 工作区的 Agent 都跑在 dell3 上，dell3 就是这个工作区的「电脑」（Raft Computer）。成员不用连自己的电脑；想把自己的电脑也接进来，可以再接，需要管理员批准。

Agent 在电脑上能执行任意命令，所以它跑在单独的用户 `raft-agent` 下，不用部署用的 `dell3` 用户（`dell3` 在 docker 组里，相当于 root）。具体限制：

- `raft-agent` 没有 sudo，也不在 docker 组。
- `/data/raft` 里的配置和数据库备份，`raft-agent` 读不到。
- 防火墙只拦 `raft-agent` 自己发起的连接：
  - 拦：容器和集群网段（10/8、172.16/12）；本机的 Postgres、RisingWave、containerd、Clash 等端口。
  - 不拦：Raft 本身（127.0.0.1:443）和外网。
- 它所有进程合计最多用 16G 内存、16 个核。

这些都由 `selfhost/bin/setup-agent-host.sh` 设置。用 root 执行一次即可，重复执行也没问题。它还会在 `/etc/hosts` 里把 `raft.efflora-ai.com` 指向 127.0.0.1，因为 dell3 自己的 Clash 会把这个域名解析成一个连不上的假地址。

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

## 内部定制（RAFT_INTERNAL）

这套 Raft 只给公司内部用，在上游的基础上做了定制。方案见 PR-A 到 PR-D 的说明，原则是**关入口，不删内核**：上游每 1–2 周发一次整仓快照，硬删的话每次合并都要重修编译。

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

（待补）

### 官方云服务的入口

（待补）

## 已知限制

- License 规定最多 5 个人类账号，不能开放自助注册。代码本身不拦注册，但第 6 个人加入任何工作区时会被代码拒绝。所以注册链接不要外传，账号由管理员邀请。
- 单个文件最大 200MB（`founder` 档的上限，见「套餐和计费」）。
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
