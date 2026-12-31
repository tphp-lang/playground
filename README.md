# TinyPHP Playground

在线编辑、运行 TinyPHP 代码的游乐场站点：前端 bunny.ui + CodeMirror 6 + Prism，
后端 TinyPHP（`Http\Web`），代码在独立沙箱目录中编译为原生二进制执行，并可按需
查看编译生成的 C 源码。

详细设计见 [DESIGN.md](DESIGN.md)。

## 构建与启动

```bash
# 1) 构建后端可执行文件（目录输入自动收集后端 .tp；examples/ 经 tphp.json ignore 排除）
tphp build . -o playground

# 2) 启动站点（运行目录需保留 view/、assets/ 与 examples/）
./playground            # Windows: ./playground.exe
```

打开 `http://localhost:8080`：

- 左侧编辑 TinyPHP 代码（name-first 语法高亮、输入自动补全、`Ctrl+Enter` 运行，
  代码自动暂存 localStorage）；
- 点顶栏「分享」或按 `Ctrl/Cmd+S` 生成压缩后的 URL 分享链接并复制剪贴板；
- 顶栏「示例」下拉可载入内置示例；`display` 类示例（如 HTTP 服务器）默认只读展示，
  可点「转为可编辑副本」解除只读后自行运行；
- 顶栏「C 编译器」下拉可切换 `tcc`（默认）/ `gcc` / `clang`（对应 `--cc` 白名单）；
- 右侧三个 Tab：
  - **运行输出**：stdout（有运行期 stderr 时附在尾部并标注）；
  - **编译诊断**：编译器诊断原文（编译失败自动切到此 Tab）；
  - **生成的 C**：点开时按需请求 `/api/cgen` 查看编译生成的 C（Prism 高亮、悬停复制；
    刚运行过的相同代码直接命中服务端缓存，几乎零等待）。代码或编译器变更后再点开
    会自动重新获取，也可点「刷新 C」手动刷新。

运行依赖 `PATH` 中的 `tphp` 编译器（需支持 `tphp build .` 目录输入读取 `tphp.json` 的 `ignore` 的版本，见 TinyPHP `doc/ops/compiler.md`）；也可在 `playground.json` 中配置 `tphpBin` / `tphpMain`。

## 编辑器与分享

### 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl/Cmd + Enter` | 运行当前代码 |
| `Ctrl/Cmd + S` | 生成分享链接并复制（拦截浏览器默认保存对话框） |
| `Ctrl + Space` | 手动唤起补全（输入标识符字符时也会自动提示） |
| `Enter`（补全选中时） | 接受选中补全项；同名关键字带片段时直接展开骨架代码 |
| `Tab` / `Shift + Tab` | 在已展开片段的占位字段间前进/后退；无活动片段时用于缩进 |
| `Esc` | 关闭补全浮窗 |
| `Ctrl + /` | 切换行注释（`//`） |

自动括号/引号闭合、行号与括号匹配已开启；输入 `#` 可补全预处理指令（`#include`/`#flag`/`#if` 等），输入 `$` 可补全当前文档已出现的变量名。词表与片段面向 TinyPHP 规范（name-first 声明、17 种类型词、13 个内置函数、预定义常量与 29 个代码片段），不以 PHP 的 `while`/`foreach`/`echo`/`switch` 作关键字补全。

### 分享链接规则与限制

- **纯前端 hash**：分享链接形如 `https://站点/#s=...`（压缩编码后的代码放在 `#` 后面），
  **代码不会上传到服务器或写入服务端分享库**。点分享后地址栏会同步更新并尝试复制到剪贴板；
  若浏览器拒绝剪贴板写入且回退复制失败，会提示手动复制地址栏。
- **打开与还原**：别人打开链接后代码以**可编辑**状态载入，可直接运行；浏览器地址栏手动修改
  链接 hash 时也会实时还原。仅打开分享链接**不会覆盖**本机 localStorage 里已有的代码草稿
  （后续手动编辑时才开始暂存新内容）；不带 hash 刷新页面时恢复 localStorage 草稿。
- **长度限制**：最终完整 URL **超过 2000 字符**时会弹出警告并提示服务端短链将在 M4 提供
  （部分浏览器或反向代理会截断超长 URL）；链接本身仍会生成并复制，超长链接自身可正常打开还原。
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
| `maxConcurrent` | `PLAYGROUND_MAX_CONCURRENT` | `2` | 并发编译/运行数上限（超出返回 429） |
| `outputLimitBytes` | `PLAYGROUND_OUTPUT_LIMIT_BYTES` | `65536` | 单路输出字节上限（超出截断） |
| `codeLimitBytes` | — | `16384` | 用户代码字节上限（16KB） |
| `cgenCacheMax` | `PLAYGROUND_CGEN_CACHE_MAX` | `64` | C 生成缓存最大条数（LRU） |
| `cgenCacheMaxBytes` | `PLAYGROUND_CGEN_CACHE_MAX_BYTES` | `16777216` | C 生成缓存总字节上限（16MB，LRU） |
| `cgenSourceLimitBytes` | `PLAYGROUND_CGEN_SOURCE_LIMIT_BYTES` | `262144` | 返回的 C 文本字节上限（256KB，仅供阅读） |
| `compiler` | — | `"tcc"` | 默认 C 编译器（`tcc`/`gcc`/`clang`） |
| `tphpBin` | `PLAYGROUND_TPHP_BIN` | `"tphp"` | 编译器可执行文件 |
| `tphpMain` | `PLAYGROUND_TPHP_MAIN` | `""` | 非空时作为参数插在 `build` 前（用于指定编译器入口脚本） |

若后端可执行文件不在项目根目录，用环境变量 `PLAYGROUND_ROOT` 指定
`view/`、`assets/`、`examples/`、`sandbox/`、`cache/` 所在的目录。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 单页界面 |
| POST | `/api/run` | 运行代码：`{"code": "...", "flags": ["--cc", "tcc"]}`（flags 可省略） |
| POST | `/api/cgen` | 按需获取生成的 C：body 同 `/api/run`（不执行产物，只编译） |
| GET | `/api/examples` | 示例列表：`[{"slug":"hello","title":"最小 Hello","kind":"run"}, ...]` |
| GET | `/api/example/:slug` | 单个示例：`{title, code, kind, desc}`；未知 slug 或路径穿越返回 `404` |
| GET | `/api/version` | `{"playground": "...", "tphp": "..."}` |
| GET | `/healthz` | 健康检查（`ok`、`active` 活跃运行数、`sandboxFreeMb`） |

### `/api/run` 响应

字段：`ok`、`stdout`、`runStderr`、`stderr`（编译诊断）、`exitCode`（超时时为 `null`）、
`compileMs`、`runMs`、`totalMs`、`truncated`、`error`（无错误为 `null`；分类：
`bad_request` / `c_interop_disabled` / `compile_error` / `compile_timeout` /
`nonzero_exit` / `run_timeout` / `output_limit` / `rate_limited` / `internal`）。
并发满返回 HTTP `429` 与 `Retry-After: 2`。

### `/api/cgen` 响应与缓存规则

缓存条目结构（HTTP `200`）：

```json
{ "cSource": "...", "stderr": "", "compileOk": true, "cTruncated": false }
```

- `compileOk` 表示 C 编译是否成功；`compile_error` 时若编译器已生成 C（例如 C 编译
  阶段失败），`cSource` 仍返回该 C 供对照，编译诊断在 `stderr`；
- 参数非法、含 C 互操作或内部启动失败不缓存，响应额外带 `error` 分类字段
  （`bad_request` / `c_interop_disabled` / `internal`）；并发满时返回 HTTP `429` +
  `Retry-After: 2` 并带 `error: "rate_limited"`；
- **缓存规则**：按 `code + flags` 内容哈希作键存于 `cache/cgen/`（沙箱外，生命周期独立）；
  `/api/run` 编译时会顺带写入同一缓存；命中缓存**不占并发名额、直接返回**；未命中才进入
  编译并发闸门（满则 429）。同 key 并发未命中只编译一次；写入采用原子替换；按
  `cgenCacheMax`（条数）与 `cgenCacheMaxBytes`（总字节）双上限 LRU 淘汰；
  `cSource` 超过 `cgenSourceLimitBytes`（默认 256KB）时截断并置 `cTruncated: true`
  （仅供阅读，不可直接再编译）。

## 限制与安全须知

- **不支持 C 互操作代码**：提交代码中出现 `extern` 声明、`#include`、`#flag`、
  `#pkgconfig`、`C_` 前缀标识符会被直接拒绝（`c_interop_disabled`）；标准库
  （如 `Json`、`Threads`）正常使用，字符串或注释里的这些字样不受影响。
- 仅允许 `--cc` 编译器选择（`tcc`/`gcc`/`clang`），不开放任意编译参数。
- 每次运行/未命中编译都在独立沙箱目录执行，结束后自动清理；超时强杀进程树并保留超时前输出。
- **当前为 L1 级沙箱**（临时目录 + 双超时 + 输出上限 + 并发限制 + C 互操作禁用），
  **仅供内网或可信环境使用**；公网部署前需按 DESIGN 完成 M4（isolate 沙箱与 IP 限流）。
- 生成的 C 中包含本机编译器路径常量（如 `TPHP_USE` 编译期回退路径），属正常现象。

## 开发与测试

```bash
# 修改示例元数据后重新生成清单
php tools/gen-examples.php

# 后端黑盒测试（M1 契约 + 示例白名单 + cgen 缓存/并发/LRU/截断）
php tests/test-api.php

# 编辑器高亮/补全/片段纯逻辑单元测试（Node 24+ 直接运行，无需浏览器）
node tests/test-editor-lang.mjs

# 前端真实浏览器 E2E（需本机 Edge/Chrome 与 Node 24+）
node tests/test-e2e.mjs

# 修改编辑器高亮/补全源码后重打前端 bundle（需 bun；装配源码在 lang.js 与 src.js）
cd tools/editor && bun install && bun build src.js --outfile ../../assets/editor/editor.bundle.js --minify --target=browser

# 若 vscode-tinyphp 词表更新，重新生成 lang-data.json（默认取 ../vscode-tinyphp，可传路径参数）
node tools/extract-lang.mjs
```
