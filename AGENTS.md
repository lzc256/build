# AGENTS.md — Multi-Project Patch Framework

本仓库用于对上游项目打补丁并构建。不包含业务代码，只有 patch 脚本和 CI 配置。

## Patch 脚本

位置：`<project>/patches/<name>.sh`

```bash
#!/bin/bash
DESCRIPTION="\
补丁用途说明:
- 第一点
- 第二点"

# $1 是目标目录
sed -i '' 's/old/new/' "$1/src/file.rs"      # BSD/macOS 语法
perl -i -0pe 's/multi\nline/replace/s' "$1"   # 多行替换
```

本地测试：
```bash
git clone https://github.com/upstream/project.git project-src
source scripts/common.sh
apply_patch <patch_name> project-src
git -C project-src diff
```

**注意**：`sed -i ''` 是 BSD 语法，Linux 上用 `sed -i`。CI 运行在 Ubuntu，但本地 macOS 需要 BSD 语法。推荐用 `perl -i -0pe` 保证跨平台。

## 添加新项目

1. 创建目录：`mkdir -p <project>/patches`
2. 添加 patch 脚本到 `patches/`
3. 创建 workflow：`.github/workflows/<project>.yml`
4. workflow 中调用：
   ```bash
   source scripts/common.sh
   apply_patch <patch_name> <target_dir>
   ```

## CI Workflows

| Workflow | 上游仓库 | 产物 |
|----------|----------|------|
| `alpine-build.yml` | `alpinelinux/` 镜像 | Docker 镜像 |
| `cmd2api-build.yml` | `caidaoli/cmd2api` | Docker 镜像 |
| `drasl-build.yml` | `theresaanna/drasl` | 二进制 |
| `dujiao-next-build.yml` | `dujiao-next/dujiao-next` | Docker 镜像（`dujiao-next` / `dujiao-next-<short>`） |
| `fcitx5-android-build.yml` | `fcitx5-android/fcitx5-android` | APK |
| `firefly-docker.yml` | `firefly-iii/firefly-iii` | Docker 镜像 |
| `fjordlauncher-build.yml` | `unmojang/FjordLauncher` | 发布（Linux/Windows/macOS） |
| `hermes-build.yml` | `NousResearch/hermes-agent` | Docker 镜像 |
| `inventree-build.yml` | `inventree/InvenTree` | Docker 镜像 |
| `inventree-app-build.yml` | `inventree/InvenTree-app` | APK |
| `loki-build.yml` | `unmojang/Loki` | Agent jar |
| `netbird-build.yml` | `netbirdio/netbird` | `netbird-anet-linux-arm64` |
| `new-api-build.yml` | `QuantumNous/new-api` | Docker 镜像 |
| `open-notebook-build.yml` | `lfnovo/open-notebook` | Docker 镜像 |
| `stealthpanda-build.yml` | `we-be/stealthpanda` | 二进制（x86_64 / arm64） |
| `yarr-build.yml` | `thesybyll/yarr` | 二进制 |
| `cleanup-images.yml` | — | 清理未打标签的镜像 |

### stealthpanda 构建参数

- Zig: `0.15.2`
- 产物: `zig-out/bin/lightpanda`
- arm64 在 `ubuntu-22.04-arm` 上原生构建（`-Dcpu=generic`），交叉编译 C 依赖会在 glibc 头文件上失败
- V8 用上游 `zig-v8-fork` 预编译包，版本从上游 `.github/actions/install/action.yml` 读取；从源码构建 V8 需要 Chromium 的 clang runtime，runner 上没有

### netbird 构建参数

- Go: 从 `go.mod` 读取
- Target: `linux/arm64`
- 依赖替换: `github.com/wlynxg/anet` → `github.com/lzc256/anet@latest`
- 产物: `netbird-anet-linux-arm64`
- 保留: 90 天

### firefly 构建参数

- Alpine: `3.23.3`
- PHP: `php85`
- 镜像: `ghcr.io/<repo>:firefly` 和 `ghcr.io/<repo>:firefly-<version>`
- 无 patch 脚本，直接在仓库内构建

## 目录说明

| 目录 | 说明 |
|------|------|
| `scripts/` | `common.sh` — `apply_patch` 函数 |
| `*/patches/` | 各项目的补丁脚本 |
| `*-src/` | 克隆的上游源码（gitignored） |
