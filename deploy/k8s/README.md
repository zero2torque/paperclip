# Kubernetes 部署

按团队规范(`starter/docs/standards/deployment.md`)落地:有状态服务进现有集群,数据库为集群外托管 PostgreSQL,清单走 kustomize,镜像固定 digest,配置全走环境变量与 K8s Secret。

## 结构

```
deploy/k8s/
├── base/                 # Deployment / Service / PVC / ConfigMap / ServiceAccount
└── overlays/
    ├── prod/             # namespace、Ingress、环境特化
    └── test/             # 临时测试实例(独立 namespace/数据库/PVC),见「测试实例」
```

## 拓扑与约束

- **单副本**:server 进程内跑 heartbeat 调度、启动恢复和 controller instance lease(`server/src/services/controller-instance-lease.ts`),丢失 lease 会直接退出。`replicas: 1`,不要加 HPA。
- **Recreate 发布**:home 卷是 RWO,滚动更新会因卷挂载失败卡住;发布期间有短暂停机,在途 agent run 会按 `doc/hot-restart-deploys.md` 的 drain 语义收敛/重试。
- **数据库在集群外**:`DATABASE_URL` 指向托管 PG(当前为 Cloud SQL `agentlaunchpad-2`,PostgreSQL 15.18,私有 IP `10.1.243.12`)。镜像内置的 embedded PostgreSQL 不使用,也不允许在集群内跑数据库。starter 建议 PG 16+,15 满足迁移要求;实例做大版本升级后应用无需改动。
- **持久化**:`/paperclip` 挂 50Gi RWO PVC(workspaces、上传、secrets master key、config)。目标是后续切到 S3 + `PAPERCLIP_SECRETS_MASTER_KEY` + `PAPERCLIP_EPHEMERAL_SERVER` 的 volume-free 形态(见 `doc/workspace-storage.md`),那时 PVC 可以移除。
- **探针**:readiness/startup 用 `/api/health`(启动完成 + `SELECT 1`);liveness 只用 TCP,数据库抖动不会触发重启。private 模式下 kubelet 探针默认 Host 是 Pod IP,会被 hostname guard 403,所以探针显式带 `Host: paperclip.leverup.xyz`(`base/deployment.yaml`);**换域名时同步修改探针的 httpHeaders**。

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
kubectl create namespace paperclip   # 若未提前创建
kubectl -n paperclip create secret generic paperclip-secrets \
  --from-literal=DATABASE_URL='postgresql://paperclip:<PASSWORD>@10.1.243.12:5432/paperclip' \
  --from-literal=BETTER_AUTH_SECRET="$(openssl rand -hex 32)" \
  --from-literal=PAPERCLIP_TOOL_ACTION_SIGNING_SECRET="$(openssl rand -hex 32)" \
  --from-literal=PAPERCLIP_SECRETS_MASTER_KEY="$(openssl rand -hex 32)" \
  --from-literal=PAPERCLIP_AGENT_JWT_SECRET="$(openssl rand -hex 32)"
```

`PAPERCLIP_AGENT_JWT_SECRET` 缺失时代码会回退到 `BETTER_AUTH_SECRET` 签名,功能不受影响;单独设置是为了以后两者独立轮换。

已有部署升级时不要重新生成。丢失后可用 `kubectl -n paperclip get secret paperclip-secrets -o jsonpath='{.data.BETTER_AUTH_SECRET}' | base64 -d` 取回。

## 2. 按环境修改 overlay

- `overlays/prod/ingress.yaml`:`host` 为 `paperclip.leverup.xyz`(nginx IngressClass,与集群现有入口一致,未配 TLS;如需 HTTPS 在此加 `spec.tls` 或用前置代理)。不需要外部入口时把该文件从 `kustomization.yaml` 移除,只用 Service + port-forward。
- **DNS**:在 Cloudflare 给 `paperclip.leverup.xyz` 加 A 记录指向 ingress 地址 `34.174.18.37`。走 Cloudflare 代理时 SSL 模式用 **Flexible**(ingress 没有 origin 证书);之后接 origin TLS 再切 Full。记录生效前用 `--resolve` 验证:`curl --resolve paperclip.leverup.xyz:80:34.174.18.37 http://paperclip.leverup.xyz/`。
- `overlays/prod/configmap-patch.yaml`:`PAPERCLIP_ALLOWED_HOSTNAMES` 放行 ingress 域名——private 模式下 Host 不在白名单会被 403。`PAPERCLIP_PUBLIC_URL` 固定为 `https://paperclip.leverup.xyz`:**不设置时服务端会把 agent 的 `PAPERCLIP_API_URL` 推导成 `http://<白名单首个域名>:<监听端口>`(即 `http://paperclip.leverup.xyz:3100`,ingress 不暴露,agent 调用报 `Cannot assign requested address`)**;设置后 auth base URL 也固定为该地址。换域名时这两处一起改。
- `base/kustomization.yaml`:镜像按 digest 固定,当前为 `sha-28c44fa2a...`(`ghcr.io/paperclipai/paperclip`)。升级时替换 digest,不要用 `latest`。
- `base/pvc.yaml`:默认 `standard-rwo` / 50Gi,可按需调整。
- `base/deployment.yaml`:默认 requests 1C/2Gi、limits 4C/8Gi;agent 并发高时调大。

## 3. 应用

```sh
kubectl apply -k deploy/k8s/overlays/prod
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

- 升级:改 `base/kustomization.yaml` 的镜像 digest → `kubectl apply -k ...`。`Recreate` 会先停旧 Pod;服务端收到 SIGTERM 后有 30s HTTP drain + run drain,`terminationGracePeriodSeconds: 180` 兜底。
- 在途 run:`hot-restart-deploys.md` 的 marker 机制面向 systemd PID,不适用于 Pod 替换;普通发布下运行中的 run 会被 drain 并重试,接受这一点再发布。
- 回滚:把 digest 换回上一版重新 apply;PVC 保留,不回滚数据。

## 6. 测试实例(paperclip-test)

`overlays/test/` 在同一集群里起一个独立实例,用来验证还没进 prod 的分支功能(例如 execution bridge)。它与 prod 完全隔离:独立 namespace(`paperclip-test`)、独立数据库(`paperclip_test`)、独立 20Gi PVC、独立签名密钥。服务名/资源名与 base 相同,靠 namespace 区分。

- **镜像**:`overlays/test/kustomization.yaml` 用 tag 固定分支镜像(`us.gcr.io/lumit-399702/paperclip:<tag>`),不动 base 里的 prod digest。构建走 Cloud Build(本地网络访问 Docker Hub 受限时也能用,参数与 CI 的 `docker.yml` 一致):

  ```sh
  gcloud builds submit --project=lumit-399702 \
    --config=deploy/k8s/cloudbuild.image.yaml \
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

- **Secret**:从 prod 的 `DATABASE_URL` 派生,签名密钥全部重新生成(测试实例不要复用 prod 密钥)。格式见 `overlays/test/secret.example.yaml`:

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

- **应用与访问**:

  ```sh
  kubectl apply -k deploy/k8s/overlays/test
  kubectl -n paperclip-test rollout status deployment/paperclip --timeout=10m
  kubectl -n paperclip port-forward svc/paperclip 3200:80   # 浏览器开 http://localhost:3200
  ```

- **访问模式**:test 用 `authenticated/private`。首次打开 `http://localhost:3200` 注册账号,并在 setup 页选择 **Claim this instance** 成为 instance admin;浏览器入口不可用时用 `kubectl -n paperclip-test exec deploy/paperclip -- pnpm paperclipai auth bootstrap-ceo`。不用 `local_trusted` 是因为 loopback 进程边界会把 kubelet 转发的连接判为 agent run,拒绝隐式 board 权限。仍**只允许经 port-forward 访问,overlay 没有 Ingress**;要加域名/Ingress 前需设置 `PAPERCLIP_PUBLIC_URL`,并把域名加进 `PAPERCLIP_ALLOWED_HOSTNAMES`(探针用的是 exec curl 连 loopback,不受 Host 头影响)。
- **升级**:改 `overlays/test/kustomization.yaml` 的镜像 tag → 重新 `kubectl apply -k`。
- **清理**:`kubectl delete namespace paperclip-test` 加 `gcloud sql databases delete paperclip_test --instance=agentlaunchpad-2`。

## 7. 常见问题

| 现象 | 排查 |
| --- | --- |
| Pod `CreateContainerConfigError` | `paperclip-secrets` 不存在或缺 key |
| startupProbe 一直失败 | 看日志是否卡在迁移:DB 不可达、账号无权限、URL 仍带 `r2dbc:` |
| 探针 403、应用日志正常 | private 模式的 Host 校验拒绝了 Pod IP;确认探针 httpHeaders 的 Host 与 allowlist 一致 |
| readiness 503 但 Pod 未重启 | 正常:数据库不可达时只摘流量,不触发 liveness |
| 升级卡在 Pod Terminating | 有长 run 在 drain;等满 180s 后 k8s 强杀,该 run 会重试 |
| 登录回调跳到错误地址 | 设置 `PAPERCLIP_PUBLIC_URL`,检查 Ingress 是否透传 `X-Forwarded-Host/Proto` |
| `/api/health` 里 `database_backup_missing` warning | 应用内置备份每小时跑一次,首次完成前会报此 warning;外部 PG 也建议在 Cloud SQL 侧保留自动备份 |
| agent 调用 API 报 `Cannot assign requested address`,地址是 `http://paperclip.leverup.xyz:3100` | 未设 `PAPERCLIP_PUBLIC_URL` 时 agent 的 `PAPERCLIP_API_URL` 由白名单域名 + 监听端口推导;确认 configmap 设置了 `PAPERCLIP_PUBLIC_URL=https://paperclip.leverup.xyz` 并重启 Pod |
