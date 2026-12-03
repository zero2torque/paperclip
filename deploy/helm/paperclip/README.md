# Kubernetes 部署(Helm)

按团队规范(`starter/docs/standards/deployment.md`)落地:有状态服务进现有集群,数据库为集群外托管 PostgreSQL,清单走 Helm,镜像固定 digest/tag,配置全走环境变量与 K8s Secret。

## 结构

```
deploy/
├── cloudbuild.image.yaml     # 测试镜像构建(Cloud Build,参数与 CI 的 docker.yml 一致)
└── helm/paperclip/
    ├── Chart.yaml
    ├── values.yaml           # 共享默认值,不含任何环境特化
    ├── values-prod.yaml      # mainnet
    ├── values-test.yaml      # testnet
    └── templates/            # 两个环境共用同一套模板
```

环境差异只存在于 values 文件,模板里没有环境分支。release 名固定为 `paperclip`(资源名为 `paperclip`、`paperclip-config`、`paperclip-home`,与迁移前的 kustomize 资源同名,便于接管)。

## 拓扑与约束

- **单副本**:server 进程内跑 heartbeat 调度、启动恢复和 controller instance lease(`server/src/services/controller-instance-lease.ts`),丢失 lease 会直接退出。`replicas: 1`,不要加 HPA。
- **Recreate 发布**:home 卷是 RWO,滚动更新会因卷挂载失败卡住;发布期间有短暂停机,在途 agent run 会按 `doc/hot-restart-deploys.md` 的 drain 语义收敛/重试。
- **数据库在集群外**:`DATABASE_URL` 指向托管 PG(当前为 Cloud SQL `agentlaunchpad-2`,PostgreSQL 15.18,私有 IP `10.1.243.12`)。镜像内置的 embedded PostgreSQL 不使用,也不允许在集群内跑数据库。starter 建议 PG 16+,15 满足迁移要求;实例做大版本升级后应用无需改动。
- **持久化**:`/paperclip` 挂 RWO PVC(workspaces、上传、secrets master key、config),prod 50Gi、test 20Gi。目标是后续切到 S3 + `PAPERCLIP_SECRETS_MASTER_KEY` + `PAPERCLIP_EPHEMERAL_SERVER` 的 volume-free 形态(见 `doc/workspace-storage.md`),那时 PVC 可以移除。
- **探针**:startup/readiness 用 httpGet `/api/health`(启动完成 + `SELECT 1`),liveness 只用 TCP,数据库抖动不会触发重启。探针 Host 头统一为 `127.0.0.1`:private 模式的 hostname guard 对 loopback 无条件放行,不依赖域名白名单,换域名不再需要改探针。
- **配置变更自动重启**:Deployment 带 `checksum/config` 注解,ConfigMap 内容变化会在 `helm upgrade` 时触发(Recreate)重建 Pod,无需手动 `rollout restart`。

## 前置条件

1. 有目标集群的 kubeconfig(本项目为 `gke_lumiterra-pro-us`)。
2. 托管 PostgreSQL 已建库,且从集群 Pod 可访问(本项目为 Cloud SQL `agentlaunchpad-2`,库 `paperclip`,私有 IP `10.1.243.12:5432`)。
3. 数据库连接串必须是 `postgresql://...`。Node 驱动不接受 R2DBC 前缀,`r2dbc:postgresql://...` 需要去掉 `r2dbc:`。
4. 数据库需 PostgreSQL 15+(迁移使用 `UNIQUE NULLS NOT DISTINCT`;starter 建议 16+)。账号需要有建表/迁移权限(启动时自动跑迁移,带 advisory lock,单副本下安全)。

仅在新实例上初始化时执行(本部署已完成):

```sh
# Cloud SQL 密码策略:至少一个小写、一个大写、一个数字、一个符号
gcloud sql users create paperclip --instance=agentlaunchpad-2 --password='<STRONG_PASSWORD>'
# gcloud 创建的用户带 cloudsqlsuperuser,可直接建库
psql 'postgresql://paperclip:<PASSWORD>@10.1.243.12:5432/postgres' -c 'create database paperclip;'
```

## 1. 创建 Secret(不入库)

三个签名/加密值用 `openssl rand -hex 32` 生成,并且**必须跨重启、跨重建保持一致**;`PAPERCLIP_SECRETS_MASTER_KEY` 丢失会导致已加密的密钥/审批数据无法解密。

```sh
kubectl create namespace paperclip   # helm 的 --create-namespace 也可以
kubectl -n paperclip create secret generic paperclip-secrets \
  --from-literal=DATABASE_URL='postgresql://paperclip:<PASSWORD>@10.1.243.12:5432/paperclip' \
  --from-literal=BETTER_AUTH_SECRET="$(openssl rand -hex 32)" \
  --from-literal=PAPERCLIP_TOOL_ACTION_SIGNING_SECRET="$(openssl rand -hex 32)" \
  --from-literal=PAPERCLIP_SECRETS_MASTER_KEY="$(openssl rand -hex 32)" \
  --from-literal=PAPERCLIP_AGENT_JWT_SECRET="$(openssl rand -hex 32)"
```

`PAPERCLIP_AGENT_JWT_SECRET` 缺失时代码会回退到 `BETTER_AUTH_SECRET` 签名,功能不受影响;单独设置是为了以后两者独立轮换。

已有部署升级时不要重新生成。丢失后可用 `kubectl -n paperclip get secret paperclip-secrets -o jsonpath='{.data.BETTER_AUTH_SECRET}' | base64 -d` 取回。

## 2. 环境 values

- `values-prod.yaml`(mainnet):镜像按 digest 固定(当前为 GCR 上 `gateway-bridge-7d4975cb7`,`us.gcr.io/lumit-399702/paperclip`),并设置 `config.allowedHostnames`、`config.publicUrl`、`ingress.host`。
- `values-test.yaml`(testnet):镜像用分支 tag,20Gi PVC、更小 resources、testnet 域名。
- **换域名只改 values 一个文件的三处**:`ingress.host`、`config.allowedHostnames`、`config.publicUrl`。`PAPERCLIP_ALLOWED_HOSTNAMES` 放行 ingress 域名(private 模式下 Host 不在白名单会被 403);`PAPERCLIP_PUBLIC_URL` 固定外部地址——**不设置时服务端会把 agent 的 `PAPERCLIP_API_URL` 推导成 `http://<白名单首个域名>:<监听端口>`(ingress 不暴露),agent 调用会报 `Cannot assign requested address`**;设置后 auth base URL 也固定为该地址。探针已统一用 loopback,不受域名变化影响。
- **DNS**:在 Cloudflare 给域名加 A 记录指向 ingress 地址 `34.174.18.37`。走 Cloudflare 代理时 SSL 模式用 **Flexible**(ingress 没有 origin 证书);之后接 origin TLS 再切 Full。记录生效前用 `--resolve` 验证:`curl --resolve <domain>:80:34.174.18.37 http://<domain>/`。
- **镜像规则**:prod 用 `image.digest`,test 用 `image.tag`;两者都没设置时 `helm template` 直接失败,避免意外部署移动 tag。
- `persistence.size`、`resources` 等其余差异也都在 values 文件里。

## 3. 安装与升级

```sh
# 本地检查:lint + 渲染
helm lint deploy/helm/paperclip -f deploy/helm/paperclip/values-prod.yaml
helm template paperclip deploy/helm/paperclip -n paperclip \
  -f deploy/helm/paperclip/values-prod.yaml

# 安装/升级
helm upgrade --install paperclip deploy/helm/paperclip \
  -n paperclip --create-namespace \
  -f deploy/helm/paperclip/values-prod.yaml
kubectl -n paperclip rollout status deployment/paperclip --timeout=10m
kubectl -n paperclip logs deployment/paperclip -f
```

首次启动会跑数据库迁移,startupProbe 给了 5 分钟预算。

集群内验证(不依赖 DNS/Ingress):

```sh
kubectl -n paperclip port-forward svc/paperclip 3100:80
curl -s http://127.0.0.1:3100/api/health | head -c 400
```

## 4. 首次登录

`authenticated/private` 下,首次打开页面后注册账号,并在 setup 页选择 **Claim this instance** 成为第一个 instance admin;浏览器入口不存在时用 CLI:

```sh
kubectl -n paperclip exec deploy/paperclip -- pnpm paperclipai auth bootstrap-ceo
```

公网暴露(`authenticated/public`)时浏览器 claim 不可用,只能用上面的 bootstrap invite 路径,并通过 `PAPERCLIP_PUBLIC_URL` 固定外部地址。

## 5. 升级与回滚

- 升级:改 `values-prod.yaml` 的 `image.digest`(或 `values-test.yaml` 的 `image.tag`)→ 重新 `helm upgrade --install ...`。`Recreate` 会先停旧 Pod;服务端收到 SIGTERM 后有 30s HTTP drain + run drain,`terminationGracePeriodSeconds: 180` 兜底。
- 在途 run:`hot-restart-deploys.md` 的 marker 机制面向 systemd PID,不适用于 Pod 替换;普通发布下运行中的 run 会被 drain 并重试,接受这一点再发布。
- 回滚:`helm -n paperclip history paperclip` 查看历史,`helm -n paperclip rollback paperclip <revision>` 回到上一版;PVC 保留,不回滚数据。

## 6. 测试实例(paperclip-test)

`values-test.yaml` 在同一集群里起一个独立实例,用来验证还没进 prod 的分支功能(例如 execution bridge)。它与 prod 完全隔离:独立 namespace(`paperclip-test`)、独立数据库(`paperclip_test`)、独立 20Gi PVC、独立签名密钥、独立 release。资源名与 prod 相同,靠 namespace 区分。

- **镜像**:用 tag 固定分支镜像(`us.gcr.io/lumit-399702/paperclip:<tag>`)。构建走 Cloud Build(本地网络访问 Docker Hub 受限时也能用,参数与 CI 的 `docker.yml` 一致):

  ```sh
  gcloud builds submit --project=lumit-399702 \
    --config=deploy/cloudbuild.image.yaml \
    --ignore-file=.gcloudignore \
    --substitutions=_IMAGE_TAG=<tag>,_COMMIT="$(git rev-parse HEAD)" .
  ```

  本地能直连 Docker Hub 时也可以直接 buildx:

  ```sh
  docker buildx build --platform linux/amd64 --target production \
    --build-arg PAPERCLIP_BUILD_COMMIT="$(git rev-parse HEAD)" \
    -t us.gcr.io/lumit-399702/paperclip:<tag> --push .
  ```

- **数据库**:与 prod 同一 Cloud SQL 实例,不同库(单副本 lease + 启动迁移要求测试实例不能共用 prod 库):

  ```sh
  gcloud sql databases create paperclip_test --instance=agentlaunchpad-2
  ```

- **Secret**:从 prod 的 `DATABASE_URL` 派生,签名密钥全部重新生成(测试实例不要复用 prod 密钥):

  ```sh
  DB_URL="$(kubectl -n paperclip get secret paperclip-secrets -o jsonpath='{.data.DATABASE_URL}' | base64 -d)"
  kubectl create namespace paperclip-test --dry-run=client -o yaml | kubectl apply -f -
  kubectl -n paperclip-test create secret generic paperclip-secrets \
    --from-literal=DATABASE_URL="${DB_URL%/*}/paperclip_test" \
    --from-literal=BETTER_AUTH_SECRET="$(openssl rand -hex 32)" \
    --from-literal=PAPERCLIP_TOOL_ACTION_SIGNING_SECRET="$(openssl rand -hex 32)" \
    --from-literal=PAPERCLIP_SECRETS_MASTER_KEY="$(openssl rand -hex 32)" \
    --from-literal=PAPERCLIP_AGENT_JWT_SECRET="$(openssl rand -hex 32)" \
    --dry-run=client -o yaml | kubectl apply -f -
  ```

- **安装与访问**:

  ```sh
  helm upgrade --install paperclip deploy/helm/paperclip \
    -n paperclip-test --create-namespace \
    -f deploy/helm/paperclip/values-test.yaml
  kubectl -n paperclip-test rollout status deployment/paperclip --timeout=10m
  # 浏览器开 https://paperclip-testnet.leverup.xyz(需先完成 DNS)
  # 或不经过 DNS,直接 port-forward:
  kubectl -n paperclip port-forward svc/paperclip 3200:80   # http://localhost:3200
  ```

- **域名/DNS**:Ingress 把 `paperclip-testnet.leverup.xyz` 指到 test namespace 的 Service(与 prod 同一 nginx 入口,未配 TLS)。在 Cloudflare 给该域名加 A 记录指向 `34.174.18.37`,代理模式 SSL 用 **Flexible**,与 prod 一致。

- **访问模式**:test 用 `authenticated/private`。首次打开域名(或 port-forward 的 `http://localhost:3200`)注册账号,并在 setup 页选择 **Claim this instance** 成为 instance admin;浏览器入口不可用时用 `kubectl -n paperclip-test exec deploy/paperclip -- pnpm paperclipai auth bootstrap-ceo`。不用 `local_trusted` 是因为 loopback 进程边界会把 kubelet 转发的连接判为 agent run,拒绝隐式 board 权限。

- **升级**:改 `values-test.yaml` 的镜像 tag → 重新 `helm upgrade --install ...`。
- **清理**:`helm -n paperclip-test uninstall paperclip`,然后 `kubectl delete namespace paperclip-test` 和 `gcloud sql databases delete paperclip_test --instance=agentlaunchpad-2`。

## 7. 从 kustomize 迁移

迁移前的 `deploy/k8s/` kustomize 清单已删除;资源名未变,通过 Helm 接管接管即可继续管理:

- **test(已完成)**:`helm upgrade --install paperclip deploy/helm/paperclip -n paperclip-test -f deploy/helm/paperclip/values-test.yaml --take-ownership`。注意:test 原探针是 exec curl,接管时 strategic merge 无法删除旧 probe handler,处理方式是先删除 Deployment 让 Helm 新建(其余资源正常接管)。迁移后已验证域名访问与健康检查。
- **prod(待执行)**:以下命令会因探针 Host 与 `checksum/config` 注解变化触发一次 Recreate 重启,执行前确认可以接受短暂停机:

  ```sh
  helm upgrade --install paperclip deploy/helm/paperclip \
    -n paperclip \
    -f deploy/helm/paperclip/values-prod.yaml \
    --take-ownership
  ```

  已用 `--dry-run=server` 验证可通过。接管前仓库固定的是旧 GHCR digest,而线上实际运行 GCR 的 `gateway-bridge-7d4975cb7` 构建;`values-prod.yaml` 已按线上实际镜像固定,接管不会换镜像。

## 8. 常见问题

| 现象 | 排查 |
| --- | --- |
| Pod `CreateContainerConfigError` | `paperclip-secrets` 不存在或缺 key |
| startupProbe 一直失败 | 看日志是否卡在迁移:DB 不可达、账号无权限、URL 仍带 `r2dbc:` |
| 探针 403、应用日志正常 | 探针统一用 `Host: 127.0.0.1`,正常不会被拦;若仍发生,确认没有覆盖 Deployment 探针 |
| readiness 503 但 Pod 未重启 | 正常:数据库不可达时只摘流量,不触发 liveness |
| 升级卡在 Pod Terminating | 有长 run 在 drain;等满 180s 后 k8s 强杀,该 run 会重试 |
| 登录回调跳到错误地址 | 设置 `PAPERCLIP_PUBLIC_URL`,检查 Ingress 是否透传 `X-Forwarded-Host/Proto` |
| 改了 values 但 Pod 没重启 | `helm upgrade` 会因 `checksum/config` 触发重建;用 `kubectl apply` 手动应用渲染文件不会 |
| `/api/health` 里 `database_backup_missing` warning | 应用内置备份每小时跑一次,首次完成前会报此 warning;外部 PG 也建议在 Cloud SQL 侧保留自动备份 |
| agent 调用 API 报 `Cannot assign requested address`,地址是 `http://<域名>:3100` | 未设 `PAPERCLIP_PUBLIC_URL` 时 agent 的 `PAPERCLIP_API_URL` 由白名单域名 + 监听端口推导;确认 values 里设置了 `config.publicUrl` 并重新 `helm upgrade` |
| `helm upgrade` 报 `invalid ownership metadata` | 资源不属于该 release;从 kustomize 迁移时加 `--take-ownership` |
