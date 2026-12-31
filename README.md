# TinyPHP Playground

在线编辑、运行 TinyPHP 代码的游乐场站点：前端 bunny.ui + CodeMirror 6，
后端 TinyPHP（`Http\Web`），代码在隔离沙箱目录中编译为原生二进制执行。

详细设计见 [DESIGN.md](DESIGN.md)。

## 构建与启动

```bash
# 1) 构建后端可执行文件（多文件显式列出）
tphp build main.tp runner.tp config.tp -o playground

# 2) 启动站点（默认同目录需保留 view/ 与 assets/）
./playground            # Windows: ./playground.exe
```

打开 `http://localhost:8080`：左侧编辑 TinyPHP 代码（支持 name-first 语法与基础
语法高亮），点「▶ 运行」或按 `Ctrl+Enter` 运行，结果展示在右侧「运行输出」与
「编译诊断」。代码自动暂存在浏览器 localStorage。

> 运行依赖 `PATH` 中的 `tphp` 编译器；默认 `--cc tcc`（最快）。若需指定其他
> 编译器或在 `playground.json` 中配置 `tphpBin` / `tphpMain`，见下节。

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
| `codeLimitBytes` | — | `16384` | 用户代码字节上限 |
| `compiler` | — | `"tcc"` | 默认 C 编译器（`tcc`/`gcc`/`clang`） |
| `tphpBin` | `PLAYGROUND_TPHP_BIN` | `"tphp"` | 编译器可执行文件 |
| `tphpMain` | `PLAYGROUND_TPHP_MAIN` | `""` | 非空时作为编译器入口脚本参数插在 `build` 前（如指定 `main.php`） |

若后端可执行文件不在项目根目录，用环境变量 `PLAYGROUND_ROOT` 指定
`view/`、`assets/`、`sandbox/` 所在的目录。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 单页界面 |
| POST | `/api/run` | 运行代码：`{"code": "...", "flags": ["--cc", "tcc"]}`（flags 可省略） |
| GET | `/api/version` | `{"playground": "...", "tphp": "..."}` |
| GET | `/healthz` | 健康检查（`ok`、`active` 活跃运行数、`sandboxFreeMb`） |

`/api/run` 响应字段：`ok`、`stdout`、`runStderr`、`stderr`（编译诊断）、
`exitCode`（超时时为 `null`）、`compileMs`、`runMs`、`totalMs`、`truncated`、
`error`（无错误为 `null`；分类：`bad_request` / `c_interop_disabled` /
`compile_error` / `compile_timeout` / `nonzero_exit` / `run_timeout` /
`output_limit` / `rate_limited` / `internal`）。

## 限制与安全须知

- **不支持 C 互操作代码**：提交代码中出现 `extern` 声明、`#include`、`#flag`、
  `#pkgconfig`、`C_` 前缀标识符会被直接拒绝（`c_interop_disabled`）；标准库
  （如 `Json`）正常使用，字符串或注释里的这些字样不受影响。
- 仅允许 `--cc` 编译器选择（`tcc`/`gcc`/`clang`），不开放任意编译参数。
- 每次运行在独立沙箱目录执行，结束（含超时/报错）后自动清理；超时强杀进程树
  并保留超时前已输出的文本。
- **当前为 L1 级沙箱**（临时目录 + 双超时 + 输出上限 + 并发限制 + C 互操作禁用），
  **仅供内网或可信环境使用**；公网部署前需按 DESIGN 完成 M4（isolate 沙箱与限流）。

## 开发测试

```bash
# 后端黑盒测试（编译、超时、截断、C 互操作、并发 429、沙箱清理）
php tests/test-api.php

# 前端真实浏览器 E2E（需本机 Edge/Chrome 与 Node 24+）
node tests/test-e2e.mjs

# 修改 CodeMirror 装配后重打前端 bundle（需 bun）
cd tools/editor && bun install && bun build src.js --outfile ../../assets/editor/editor.bundle.js --minify --target=browser
```
