# Multi-Project Patch Framework

对上游项目打补丁并构建的框架。仓库里没有业务代码，只有补丁脚本和 CI 配置。

## 目录结构

```
.
├── scripts/
│   └── common.sh              # apply_patch / apply_all_patches
├── <project>/patches/         # 每个项目的补丁，文件名排序即应用顺序
│   ├── 001-fetch-deps.sh      #   .sh 直接执行，$1 是目标目录
│   └── 002-some-change.patch  #   .patch 走 git apply --3way
├── .github/workflows/         # 一个项目一个 workflow
├── AGENTS.md                  # 各项目的构建参数
└── README.md
```

## Patch 的两种形式

| 形式 | 执行方式 | 用途 |
|------|----------|------|
| `.patch` | `git apply --3way` | 对上游文件的改动 |
| `.sh` | 直接执行，`$1` 为目标目录 | 构建时拉取依赖、生成文件、改写不需要静态 patch 的上游源码（如 `new-api/patches/privacy-masking/001-fetch-magpie.sh`）|

同一个目录内按文件名排序依次执行，所以 `001-` 可以先取依赖、`002-` 再打补丁。任何一个 entry 失败，`apply_patch` 立即返回非 0 —— 不要依赖 `set -e`，它在 `&&` 列表里不生效。

## 生成新的 patch

1. 克隆上游，改代码：
   ```bash
   git clone https://github.com/<upstream>/<repo>.git <project>-src
   cd <project>-src && git checkout -b my-patch
   ```
2. 用 `--full-index` 生成，浅克隆的 CI 才能 3-way 合并：
   ```bash
   git diff --full-index > /path/to/project/patches/01-my-patch/001-my-change.patch
   ```
3. 本地验证：
   ```bash
   source scripts/common.sh
   apply_patch 01-my-patch <project>-src
   git -C <project>-src diff
   ```

## 已有项目

| 项目 | 补丁 | Workflow |
|------|------|----------|
| `drasl` | `01-merge-pr-278` | `drasl-build.yml` |
| `dujiao-next` | `loop-card-secret`、`remove-ads` | `dujiao-next-build.yml` |
| `fcitx5-android` | `01-trigger-rime-sync`、`02-plugin-sync-module`、`03-rename-package` | `fcitx5-android-build.yml` |
| `fjordlauncher` | `01-remove-msa-requirement` | `fjordlauncher-build.yml` |
| `hermes` | `dockerfile-patch`、`matrix-location`、`uid-remap`、`webhook-v1` | `hermes-build.yml` |
| `inventree` | `01-slim-packages` … `04-fix-frontend-path` | `inventree-build.yml` |
| `inventree-app` | `debug-signing` | `inventree-app-build.yml` |
| `loki` | `android`、`stubs` | `loki-build.yml` |
| `netbird` | `01-android-anet` | `netbird-build.yml` |
| `new-api` | `balance-script`、`billing-header-filter`、`build-version`、`channel-list-order`、`classic-build`、`oauth-step-up`、`privacy-masking`（含 `009`/`010`）、`secondary-domain`、`self-use-default-price` | `new-api-build.yml` |
| `open-notebook` | `01-runtime-slim-copy` … `05-surrealdb-log-level` | `open-notebook-build.yml` |
| `yarr` | `crawler_filter`、`increase_fever_limit`、`reduce_retention` | `yarr-build.yml` |

`alpine`、`cmd2api`、`firefly`、`stealthpanda` 没有补丁目录，workflow 直接构建上游仓库；见 `AGENTS.md` 的 workflow 一览。

## 公共函数

```bash
source scripts/common.sh
apply_patch <patch_name> <target_dir>          # 单个补丁目录
apply_all_patches <project_name> <target_dir>  # 项目的全部补丁，按目录名排序
```

`apply_patch` 会搜索所有 `{project}/patches/` 找名字匹配的目录，所以不需要写项目名。

## GitHub Actions

推送后进入 Actions 页面选择对应 workflow 运行；多数 workflow 也支持定时检查上游新版本后自动构建。产物推送到 `ghcr.io/<repo>` 或上传为 artifact / release。
