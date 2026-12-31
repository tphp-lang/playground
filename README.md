# TinyPHP Playground

在线编辑、运行 TinyPHP 代码的游乐场站点：前端 bunny.ui + CodeMirror 6（轻量语法高亮），
后端 TinyPHP（`Http\Web`），代码在独立沙箱目录中编译为原生二进制执行。

详细设计见 [DESIGN.md](DESIGN.md)。

## 构建与启动

在项目根目录运行（需使用支持目录输入读取 `tphp.json` `ignore` 的 TinyPHP 编译器版本）：

```bash
# 方式一：直接编译并运行（自动收集根目录后端 .tp 生成 main.exe 并启动）
tphp run .

# 方式二：先构建可执行文件再运行
tphp build . -o playground
./playground            # Windows: ./playground.exe
```

运行目录需保留 `view/`、`assets/` 与 `examples/`（在项目根直接启动时会自动识别当前目录为资源根；若把二进制拷到别处运行，可设环境变量 `PLAYGROUND_ROOT` 指定资源目录）。

## Linux 服务器部署（含交叉编译）

交叉编译出的 `main.bin` 只是**后端站点程序**；访客提交的代码还需要**服务器上的 Linux 版 `tphp` 编译器**实时编译执行。Windows 上的 `tphp.exe` 不能放到 Linux 服务器里运行。只上传 `main.bin` 而服务器没有 Linux `tphp`，运行请求会报编译器启动失败（`internal`，诊断中提示 `exec failed for 'tphp'`）。

1. 本地交叉编译后端（生成静态链接的 Linux ELF）：

   ```bash
   tphp build . -os linux -o main.bin
   ```

2. 在 Linux 服务器上准备 Linux 版编译器：下载 TinyPHP Linux 发行包（如 `tphp-linux-x86_64.zip`），完整解压到如 `/opt/tphp`（**必须保留发行包内的 `tphp` 同级 `lib/`、`runtime/`、`tcc/` 目录**），并赋予执行权限 `chmod +x /opt/tphp/tphp`。

3. 上传站点文件到部署目录（如 `/srv/playground`）：`main.bin`、`view/`、`assets/`、`examples/`。

4. 在 `/srv/playground/playground.json` 配置**绝对路径**编译器（避免 systemd/面板后台进程 `PATH` 精简找不到命令）：

   ```json
   {
     "port": 8080,
     "tphpBin": "/opt/tphp/tphp",
     "compiler": "tcc",
     "maxConcurrent": 2
   }
   ```

   若希望默认走 PATH 中的 `tphp`，请确保运行 `main.bin` 的进程环境 `PATH` 包含 `/opt/tphp`（例如 systemd service 中设置 `Environment="PATH=/opt/tphp:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin"` 与 `WorkingDirectory=/srv/playground`）。

5. 启动并验证：

   ```bash
   cd /srv/playground
   PLAYGROUND_ROOT=/srv/playground ./main.bin
   # 另开终端检查：
   curl http://127.0.0.1:8080/healthz    # ok:true，且 sandboxFreeMb > 0
   ```

> **安全提醒**：当前沙箱为 L1 级（仅适合内网/可信环境）。直接放到公网后，任何人都能在你的服务器上编译执行 TinyPHP 代码（C 互操作虽已禁用，但仍可使用标准库文件/进程/网络能力）。公网访问前请先用反向代理做访问限制（如 Nginx `auth_basic` 密码认证或 IP 白名单，把配置放在 `location /` 内），待完成 M4（isolate 沙箱与 IP 限流）后再对外开放。

打开 `http://localhost:8080`：

- 左侧编辑 TinyPHP 代码（name-first 轻量语法高亮、`Ctrl+Enter` 运行，代码自动暂存 localStorage）；
- 顶栏「示例」下拉可载入内置示例；`display` 类示例（如 HTTP 服务器）默认只读展示，
  可点「转为可编辑副本」解除只读后自行运行；
- 点顶栏「分享」或按 `Ctrl/Cmd+S` 生成压缩后的 URL 分享链接并复制剪贴板；
- 右侧两个 Tab：**运行输出**（stdout，有运行期 stderr 时附在尾部并标注）与
  **编译诊断**（编译器诊断原文，编译失败自动切到此 Tab）。

页面**不设编译器选择项**（默认按 `tcc` 编译），也**不提供「生成的 C」展示**。运行依赖
`PATH` 中的 `tphp` 编译器（构建后端需支持 `tphp build .` 目录输入读取 `tphp.json` 的 `ignore`
的版本）；也可在 `playground.json` 中配置 `tphpBin` / `tphpMain`。

## 编辑器与分享

### 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl/Cmd + Enter` | 运行当前代码 |
| `Ctrl/Cmd + S` | 生成分享链接并复制（拦截浏览器默认保存对话框） |
| `Ctrl + /` | 切换行注释（`//`） |

编辑器提供**轻量语法高亮**（关键字、内置类型、字符串/heredoc、注释、数字、预处理指令、
`name-first` 类型注解、命名空间与成员名区分着色，遵循 TinyPHP 规范而非 PHP 词表）以及
自动闭合括号/引号、括号匹配、行号和 4 空格缩进。为保持轻量，**不提供自动补全弹窗与代码片段引擎**。

### 分享链接规则与限制

- **纯前端 hash**：分享链接形如 `https://站点/#s=...`（压缩编码后的代码放在 `#` 后面），
  **代码不会上传到服务器或写入服务端分享库**。点分享后地址栏会同步更新并尝试复制到剪贴板；
  若浏览器拒绝剪贴板写入且回退复制失败，会提示手动复制地址栏。
- **打开与还原**：别人打开链接后代码以**可编辑**状态载入，可直接运行；浏览器地址栏手动修改
  链接 hash 时也会实时还原。仅打开分享链接**不会覆盖**本机 localStorage 里已有的代码草稿
  （后续手动编辑时才开始暂存新内容）；不带 hash 刷新页面时恢复 localStorage 草稿。
- **长度限制**：最终完整 URL **超过 2000 字符**时会弹出警告提示超长风险（部分浏览器或反向代理
  会截断超长 URL）；链接本身仍会生成并复制，超长链接自身可正常打开还原。
- **容错与兼容**：损坏或截断的分享 hash 会提示「分享链接无效或已损坏」并回退本地草稿或默认示例。
  不支持 `CompressionStream` 的极旧浏览器会自动降级为不压缩的 `#u=` hash 格式。

## 配置

在项目根放置 `playground.json`（可选，参考 `playground.json.example`），
或通过环境变量覆盖常用项：

| 配置键 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `port` | `PLAYGROUND_PORT` | `8080` | 监听端口 |
| `compileTimeoutMs` | `PLAYGROUND_COMPILE_TIMEOUT_MS` | `10000` | 编译超时（毫秒） |
| `runTimeoutMs` | `PLAYGROUND_RUN_TIMEOUT_MS` | `5000` | 执行超时（毫秒） |
| `maxConcurrent` | `PLAYGROUND_MAX_CONCURRENT` | `2` | 并发运行数上限（超出返回 429） |
| `outputLimitBytes` | `PLAYGROUND_OUTPUT_LIMIT_BYTES` | `65536` | 单路输出字节上限（超出截断） |
| `codeLimitBytes` | — | `16384` | 用户代码字节上限（16KB） |
| `compiler` | — | `"tcc"` | 后端使用的 C 编译器（默认 `tcc`，页面不提供选择项） |
| `tphpBin` | `PLAYGROUND_TPHP_BIN` | `"tphp"` | 编译器可执行文件 |
| `tphpMain` | `PLAYGROUND_TPHP_MAIN` | `""` | 非空时作为参数插在 `build` 前（用于指定编译器入口脚本） |

若后端可执行文件不在项目根目录，用环境变量 `PLAYGROUND_ROOT` 指定
`view/`、`assets/`、`examples/`、`sandbox/` 所在的目录。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 单页界面 |
| POST | `/api/run` | 运行代码：`{"code": "..."}`（可选 `flags` 仅做白名单校验，页面不发送） |
| GET | `/api/examples` | 示例列表：`[{"slug":"hello","title":"最小 Hello","kind":"run"}, ...]` |
| GET | `/api/example/:slug` | 单个示例：`{title, code, kind, desc}`；未知 slug 或路径穿越返回 `404` |
| GET | `/api/version` | `{"playground": "...", "tphp": "..."}` |
| GET | `/healthz` | 健康检查（`ok`、`active` 活跃运行数、`sandboxFreeMb`） |

`/api/run` 响应字段：`ok`、`stdout`、`runStderr`、`stderr`（编译诊断）、`exitCode`（超时时为 `null`）、
`compileMs`、`runMs`、`totalMs`、`truncated`、`error`（无错误为 `null`；分类：
`bad_request` / `c_interop_disabled` / `compile_error` / `compile_timeout` / `nonzero_exit` /
`run_timeout` / `output_limit` / `rate_limited` / `internal`）。并发满返回 HTTP `429` 与 `Retry-After: 2`。

## 限制与安全须知

- **不支持 C 互操作代码**：提交代码中出现 `extern` 声明、`#include`、`#flag`、`#pkgconfig`、
  `C_` 前缀标识符会被直接拒绝（`c_interop_disabled`）；标准库（如 `Json`）正常使用，
  字符串或注释里的这些字样不受影响。
- 接口拒绝非白名单编译参数（`--cflag` 等一律返回 `bad_request`），不向外部命令透传任意编译选项。
- 每次运行在独立沙箱目录执行，结束后自动清理；超时强杀进程树并保留超时前输出。
- **当前为 L1 级沙箱**（临时目录 + 双超时 + 输出上限 + 并发限制 + C 互操作禁用），
  **仅供内网或可信环境使用**；公网部署前需完成 M4（isolate 沙箱与限流，目前暂缓）。

## 开发测试

```bash
# 修改示例元数据后重新生成清单
php tools/gen-examples.php

# 后端黑盒测试（运行契约、超时/截断、C 互操作禁用、示例白名单与并发 429）
php tests/test-api.php

# 编辑器语法高亮纯逻辑单元测试（Node 24+ 直接运行，无需浏览器）
node tests/test-editor-lang.mjs

# 前端真实浏览器 E2E（需本机 Edge/Chrome 与 Node 24+）
node tests/test-e2e.mjs

# 修改编辑器高亮源码后重打前端 bundle（需 bun；源码在 tools/editor/lang.js 与 src.js）
cd tools/editor && bun install && bun build src.js --outfile ../../assets/editor/editor.bundle.js --minify --target=browser
```
