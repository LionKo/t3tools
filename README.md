# T3Tools (Windows)

面向 **Windows 桌面版 T3 Code** 的零改包原生增强插件，支持 **Antigravity（多账号实例）+ Codex** 及 T3 Code 内置渠道。

> 以下功能截图均由演示数据生成，不含真实账号或本地环境信息。

## 核心功能

### 1. 输入框旁实时监控条
实时显示当前会话的生成速度（`tok/s`）、首字延迟（`TTFT`）、缓存命中率与约 5 分钟保活倒计时、上下文窗口占用及压缩次数。

![输入框旁实时监控条](docs/screenshots/01-composer-bar.png)

### 2. 可折叠运行进度 & 模型组剩余额度浮窗
实时展示当前运行阶段与本轮步骤耗时，并列呈现当前账号各模型组（5h / 周）剩余额度与重置倒计时；点击标题栏一键折叠并记住状态。

![可折叠运行进度与模型组额度浮窗](docs/screenshots/02-overview-card.png)

### 3. 周限额周期用量概览 & 53 周热力图
默认按周限额周期自动汇总请求数、Token 细拆、缓存命中率与参考费用，提供趋势排行与 **53 周 SVG 活跃热力图**（支持切换 Token / 请求数 / 费用 / 错误）。

![周限额周期用量概览与 53 周热力图](docs/screenshots/03-weekly-overview.png)

### 4. 原生深浅色主题同步 & 多模型对比
毫秒级跟随 T3 Code 深浅色主题切换；并排对比各模型的 Token / 费用占比、健康状态、缓存命中率与中位 / 峰值速度。

![原生深浅色主题同步与多模型对比](docs/screenshots/04-theme-and-models.png)

### 5. 请求明细多维筛选 & 异常掉缓存标出
按渠道、账号、模型、状态与会话多维筛选单次请求；精准标出短间隔内的 `缓存归零` / `命中骤降`，并自动排除冷启动与上下文压缩误报。

Antigravity 请求优先显示对话库记录的响应模型 ID（`gen_metadata.data → 1.19 response_model`）。搜索 `neon-s` 等后缀可以查找对应记录。模型名差异只表示请求名与响应 ID 归一化后不同，无法据此确认服务端内部版本。未记录响应 ID 时不推测后缀。旧版同步记录需由来源电脑更新后重新同步才能补齐。

![请求明细多维筛选与异常掉缓存](docs/screenshots/05-requests-anomaly.png)

### 6. 可选多机数据同步汇总（默认关闭）
指定任意共享同步目录（OneDrive / Dropbox / iCloud / Syncthing / NAS）即可汇总多台电脑的用量、费用与热力图，支持按电脑筛选对比；每机独写子目录（gzip 分片 + SHA-256 校验），不改动任何原生配置。

![多机数据同步汇总](docs/screenshots/06-multi-machine-sync.png)

### 7. 可选 Connect 跨机实时桥接（默认关闭）
通过 T3 Code Connect 远程操作另一台电脑时，可以实时查看远端的速度、上下文、运行步骤与账号额度。桥接只提供经过筛选的只读数据。

两端使用 0.1.22 或更高版本时，在共享端选择「专网自动识别」，在查看端导入新配对码一次。双向查看需要双方都开启共享并各自导入对方的配对码。已迁移并显示「自动发现」的设备可以直接使用。

- 支持官方 Tailscale 和 PrismDesk 整机虚拟网卡模式。两端需要处于可以互访的专网，系统时钟误差应小于两分钟。
- 「自动发现」按设备名筛选在线节点，兼容 PrismDesk 默认的 `prismdesk-` 前缀。每次请求都用配对密钥和环境 ID 校验签名。切换客户端或地址变化时会自动重连，已验证的实际地址显示在设备卡片上。
- 两条线路同时可用时优先保持当前连接。关闭「自动发现」可以固定当前已验证的地址。局域网、反向代理、SSH 隧道和旧版配对码保留原有固定地址方式。

![Connect 跨机实时桥接](docs/screenshots/07-remote-bridge.png)

## 抗更新设计

- **零改包只读**：不修改 `app.asar` / `server.asar`，仅只读解析本地会话与额度数据，自有索引独立存放在 `~/.t3tools/telemetry.sqlite`。
- **松耦合注入**：通过 `--remote-debugging-port=0` 经 CDP 挂载 **Shadow DOM**，选择器锚点外置在 `config/selectors.json`。
- **独立看板兜底**：同步提供本地 `http://127.0.0.1:17373`，即使宿主大改版仍可完整使用全部功能。

## 快速开始（Windows）

### 安装包安装（推荐，免环境依赖）

前往 [GitHub Releases](https://github.com/LionKo/t3tools/releases) 下载最新版 `T3Tools-Setup-vX.Y.Z-win-x64.exe`（或免安装便携版 `portable.zip`）：
- 内置便携版 Node.js，免 UAC 双击安装到 `%LOCALAPPDATA%\T3Tools`，自动配置快捷方式与调试端口；
- 托盘常驻并自动吸附 T3 Code，后续版本支持托盘 / 看板内一键增量自动更新（SHA-256 校验、失败自动回滚）。

### 源码运行（零 npm 依赖）

Windows 请使用 Node.js 24.16.0 至 24.x 或 26.1.0 及以上版本，包含 [libuv Windows TCP 连接崩溃修复](https://github.com/nodejs/node/pull/62561)。若本机 Node.js 缺少补丁，安装脚本会优先复用构建缓存，必要时从 nodejs.org 下载校验过的专用 x64 运行时，保存在 `~/.t3tools`，不修改系统 Node.js。诊断命令 `doctor` 检查当前命令行的版本，`status` 显示正在运行的守护进程版本。

```powershell
# 编译托盘程序、创建快捷方式并注入调试端口（可选追加 -AutoStart -StartMinimized）
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

> 如需不常驻托盘、随 T3 Code 同启同退，可追加 `-WrapperMode` 参数。

<details>
<summary>常用命令（开发 / 诊断 / 卸载）</summary>

```powershell
node bin/t3tools.mjs tray              # 启动托盘程序（加 --tray 静默进托盘）
node bin/t3tools.mjs doctor            # 环境、进程与数据源一键诊断
node bin/t3tools.mjs status            # 查看守护进程与 CDP 挂载状态
node bin/t3tools.mjs snapshot          # 命令行预览当前会话与本周统计
node --test tests/*.test.mjs           # 运行全部测试
npm run test:release                  # 本地快速检查发布流程、更新器和界面打包
powershell -ExecutionPolicy Bypass -File .\scripts\build-tray.ps1      # 编译 T3Tools.exe
powershell -ExecutionPolicy Bypass -File .\scripts\build-release.ps1   # 本地构建 Release
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1       # 无损还原并卸载
```

</details>

### 发布与失败重试

1. 本地运行 `npm run test:release` 及本次修改涉及的测试。更新 `package.json` 版本后，推送相同版本的 `vX.Y.Z` 标签。也可手动运行 Release 工作流，在 `notes` 中填写更新摘要，创建草稿时会一并写入。
2. Windows 上的 `build` 任务运行全量测试，复用已校验的 Node.js，构建并验证安装包、便携版和增量包。升级 Node.js 时同步更新工作流的 `NODE_VERSION` 和官方 `SHASUMS256.txt` 中 `win-x64/node.exe` 的 `NODE_EXE_SHA256`。
3. 如果只有 `publish` 失败，在原工作流运行页选择 **Re-run failed jobs**。发布任务按原构建的产物 ID 取回五个文件，重新校验 SHA-256 后继续发布草稿。产物保留 14 天，过期或被删除后需选择 **Re-run all jobs** 重新构建。已公开的版本不会被覆盖。
