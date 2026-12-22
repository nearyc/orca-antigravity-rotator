# proxy-deps（可选本地代理辅助脚本）

本目录存放 **可选** 的本地代理监控、Mihomo 多端口启动/刷新、`agy` 透明代理包装器与 ProxyBridge 模板配置。

> 插件本身对本目录**零硬依赖**；不使用代理分流或监控面板的用户可直接忽略。

## 安全说明

- **严禁把个人机场订阅链接、`sub.yaml`、`config.yaml`、`*.log` 或运行态二进制（`mihomo.exe`、`agy.exe`）提交到 Git。**
- 订阅链接请放到环境变量 `MIHOMO_SUB_URL`，或同目录下的本地文件 `sub-url.txt`（已加入 `.gitignore`）。

## 目录内容

| 文件 | 用途 |
| :--- | :--- |
| `dashboard.mjs` | 本地 `http://127.0.0.1:19099` 实时分流监控面板（零第三方依赖，仅需 Node.js） |
| `start.ps1` | 静默、防重复启动同目录下的 `mihomo.exe` |
| `update-sub.ps1` | 从 `MIHOMO_SUB_URL` / `sub-url.txt` 拉取订阅，校验后无中断热重载 `mihomo` |
| `agy-shim/main.go` | `agy` 透明代理包装器源码（读取 `~/.config/orca-agy-rotator/active-proxy.txt`） |
| `proxybridge/skydive-jp.pbprofile.example` | ProxyBridge TCP+UDP 进程级代理配置模板 |

## 快速使用（Windows）

1. 将官方 `mihomo.exe` 放到本目录（或你自己的目录），并创建 `sub-url.txt` 写入 ClashMeta 订阅链接。
2. 运行 `powershell -ExecutionPolicy Bypass -File update-sub.ps1` 生成并校验 `config.yaml`，再运行 `start.ps1` 启动。
3. 需要 `agy` 按账号走不同出口时，编译 `agy-shim`：
   ```powershell
   cd agy-shim
   $env:CGO_ENABLED = '0'
   go build -ldflags '-s -w' -o "$env:USERPROFILE\.config\orca-agy-rotator\bin\agy.exe" main.go
   ```
   并将 `%USERPROFILE%\.config\orca-agy-rotator\bin` 放到用户 `PATH` 最前面。
4. 需要 Skydive / WebRTC UDP 透明代理时，复制 `proxybridge/skydive-jp.pbprofile.example` 为 `skydive-jp.pbprofile` 后按需调整节点与进程名。
5. 在 Orca 插件 **「代理监控 → 本地脚本与地址配置」** 中填写实际路径并保存即可。
