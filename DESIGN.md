# TinyPHP Playground 设计稿

在线编辑、运行、分享 TinyPHP 代码的游乐场站点。对标
[V Playground](https://play.vlang.io/)（`v-playground-main`），发挥 TinyPHP
"源码编译为独立二进制、且编译产物是可读 C"的特色。

## 一、参考项目结论

| 参考 | 取什么 |
| --- | --- |
| `v-playground-main` | 产品形态与后端契约：`POST /run`（code + build/run 参数）→ 输出；端点清单（run / cgen 看生成的 C / format / share / version）；**isolate 沙箱**（box-id + cgroups 配额）；前端 **CodeMirror 6** + esbuild |
| `web-site` | 后端骨架：TinyPHP 自身 `Http\Web` 路由表 + `view/` HTML + HTMX（`hx-get` 懒加载、`bny-md` 扩展）；示例页 `/example/:slug` **白名单**模式 |
| `bunny.ui` | 前端 UI：HTMX 拓展组件库，`Button/Grid/Card/Tabs/Table/Code/Form/Select`；`bny-code`（highlight.js 高亮 + 复制 + `hx-get` 载入）；直接引 `bunny.css/bunny.js` 无框架依赖 |
| `vscode-tinyphp` | 语言能力：`server/src/tinyphp-parser.ts` 的**关键字/类型/函数/常量/片段补全表**；TextMate 语法定义（移植为网页编辑器高亮） |

## 二、定位与功能范围

**核心用户故事**：打开站点 → 看到可编辑的示例代码 → 点运行 → 看到 stdout /
编译错误 / 执行耗时 → 切 Tab 看编译生成的 C 源码 → 复制链接分享。

功能按里程碑分批：

- **M1 最小闭环**：单页编辑 + 运行 + 输出（stdout/stderr/退出码/耗时）
- **M2 内容**：内置示例库、**生成的 C 源码 Tab**（TinyPHP 特色）、编译参数（白名单）
- **M3 体验**：TinyPHP 轻量语法高亮、URL/localStorage 分享（不做补全与片段引擎）
- **M4 安全**：沙箱强化（isolate）、并发与限流（**公网部署前必须完成**）

**范围决策（显式）**：

- **单文件**：只收一份入口代码（TinyPHP 的多文件 `use` 不在 playground 范围）；
- **不做账号**：无登录、无代码历史，分享靠 URL（M3）/短链（M4）；
- **站点语言**：中文为主（面向国内用户），代码与标识符保持英文；
- **不做的事**：在线格式化（TinyPHP 无 formatter）、测试模式（对标 v-playground
  的 run_test，暂无对应能力）。

## 三、总体架构

```text
浏览器
  ├─ view/index.html        bunny.ui 组件 + HTMX（页面级交互）
  ├─ assets/editor.bundle.js  CodeMirror 6 装配 + TinyPHP 轻量语言高亮
  └─ POST /api/run ────────► TinyPHP 后端（main.tp）
                               ├─ 路由：页面 / API / 示例白名单
                               └─ runner：临时目录 → tphp build → 执行 → 收集 → 清理
```

- **后端**：TinyPHP 自身（`Http\Web`），与 web-site 同构——既是产品也是
  TinyPHP 自举能力的展示。
- **前端**：bunny.ui（布局/组件）+ HTMX（交互）+ **CodeMirror 6**（编辑区）。
  bunny.ui 没有代码编辑器组件（`bny-code` 只做展示），编辑区独立接入，
  选型对齐 v-playground（CM6 比 Monaco 轻得多，适合无框架页面）。
- **构建**：前后端皆无重型构建——bunny.ui 直接引产物；CM6 用 esbuild 打一个
  `editor.bundle.js`（v-playground 同款做法）；后端 `tphp build main.tp -o playground`。

## 四、页面设计（bunny.ui 组件映射）

```text
┌──────────────────────────────────────────────────────────┐
│ 顶栏  Logo「TinyPHP Playground」  [示例 ▾]  [运行] [分享] │  ← Grid + Button + Select
├──────────────────────────────┬───────────────────────────┤
│ 编辑区（CodeMirror 6）        │ 输出区（Tabs）            │  ← bunny Tabs
│  - TinyPHP 轻量高亮           │  ├ 运行输出（stdout/err） │
│  - 行号、括号匹配              │  ├ 生成的 C               │  ← bny-code 展示
│                              │  └ 编译诊断               │
├──────────────────────────────┴───────────────────────────┤
│ 状态栏：编译 0.3s · 执行 0.02s · exit 0 · tcc             │  ← Card/小字
└──────────────────────────────────────────────────────────┘
```

- 桌面：左右分栏（Grid `1fr 1fr`，可拖拽调宽，宽度存 localStorage）；
  移动端：上下堆叠 + Tabs 切换。
- **快捷键**：`Ctrl/Cmd+Enter` 运行（playground 标配）、`Ctrl/Cmd+S` 拦截
  为"复制分享链接"（不触发浏览器保存）。
- **运行交互（技术边界）**：**HTMX 只负责 HTML 片段/页面加载**（如骨架、
  静态片段），**JSON API 一律走原生 `fetch`**——HTMX 默认把响应插入 DOM，
  拿来接 JSON 需要 hack（`hx-swap=none` + 自定义事件），不如直连直白。
  运行前 JS 读 CodeMirror 内容 → `fetch('/api/run', ...)` → 响应 JSON →
  JS 分发到三个 Tab 与状态栏；运行中按钮 loading，收到 429 显示
  "稍后重试（Retry-After 秒）"提示态。
- 主题：跟随 bunny.ui 现有变量，暗色为主（代码站惯例）。

## 五、后端设计

### 5.1 路由表（main.tp）

| 方法 | 路径 | 里程碑 | 说明 |
| --- | --- | --- | --- |
| GET | `/` | M1 | 主页（编辑 + 输出单页） |
| POST | `/api/run` | M1 | 运行代码（JSON 进、JSON 出；契约一次定型） |
| GET | `/api/version` | M1 | playground 与 TinyPHP 版本（状态栏展示） |
| GET | `/healthz` | M1 | 健康检查（版本 + sandbox 磁盘余量 + 活跃运行数） |
| POST | `/api/cgen` | M2 | **按需**取生成的 C（body 同 `/api/run`；见 5.3） |
| GET | `/api/examples` | M2 | 示例列表（slug + 标题） |
| GET | `/api/example/:slug` | M2 | 单个示例源码（白名单文件映射，防路径穿越） |

M3 追加：`POST /api/share`（存短链，服务端文件/SQLite 落地）与
`GET /s/:id`（分享落地页）。

### 5.2 `/api/run` 契约

请求（JSON）：

```json
{ "code": "function main(): void { println(\"hi\"); }",
  "flags": ["--cc", "tcc"] }
```

- `code` 上限 **16KB**（一般示例 <4KB，收紧以降低编译成本与攻击面）；
- `flags` **白名单**校验（**只允许 `--cc` 取值 `tcc|gcc|clang`**；**不开放
  `--cflag` 或任何其他编译参数透传**），其余字段一律拒绝——编译参数是攻击面。
  **契约一次定型**：M1 后端即实现 `--cc` 校验（默认 tcc），M2 只是前端加选择 UI。

### 5.2.1 用户代码禁用 C 互操作（安全红线）

**裁决：用户提交的代码不得使用 C 互操作能力**（防止 `extern C_system` 之类
直接直通 libc、绕过一切库层约束）：

- **禁止出现在用户提交代码中**：
  - 指令：`#include`、`#flag`、`#pkgconfig`（**`#if/#elseif/#else/#endif`
    条件编译允许**，纯编译期分支无外部副作用）；
  - `extern` 函数声明（其唯一用途是引入 C 函数）；
  - `C_` 前缀标识符（`extern` 禁掉后已无法声明新 C 符号，此项作双保险拦截）；
- **不受此限**：安装库 `lib/` 与已装包内部的 `#flag`/`extern` 照常工作
  （Json/Os 等基础库本就依赖 C 依赖声明）——**约束只针对 playground 写入的
  那一个用户入口文件**，不波及库；
- **触发即拒绝**：分类 `error:"c_interop_disabled"`（`ok:false`，HTTP 200
  语义同 compile_error，不进入编译阶段），`stderr` 写明命中的具体语法与
  "playground 暂不支持 C 互操作代码"；
- **实现方式（双轨）**：
  - 目标态：编译器支持沙箱代码开关 `tphp build --sandbox-code`（**只对指定
    的用户入口文件**在词法/解析期拒绝上述语法，库文件豁免）——开关由
    playground 调用，不作为普通用户主打的编译参数；
  - M1 先行兜底：runner 内置轻量词法检查（**先剔除注释与字符串字面量**，再
    按 token 匹配上述特征，避免 `println("extern")` 之类误伤），编译器开关
    落地后切换（检查函数收敛在 runner 一处）。

### 5.2.2 响应字段 → 前端三个 Tab 的固定映射

三个 Tab 内容不重叠、含义固定：

| Tab | 数据来源 | 何时有内容 |
| --- | --- | --- |
| **运行输出** | `stdout`（`runStderr` 非空时附在尾部显示） | 成功编译并执行后（**超时也保留已产出部分**） |
| **编译诊断** | `stderr`（**编译阶段** stderr——编译器诊断原文） | 编译失败/编译超时/警告 |
| **生成的 C** | 独立请求 `/api/cgen`（命中 5.3 缓存） | 点开该 Tab 时懒加载 |

状态栏统一放 `error` 分类（如 `run_timeout`）与耗时/退出码；运行期非 0
退出的说明行显示在"运行输出"末尾，不占用"编译诊断"Tab。

响应（JSON）：

```json
{ "ok": true,
  "stdout": "hi\n", "runStderr": "", "stderr": "", "exitCode": 0,
  "compileMs": 312, "runMs": 18, "totalMs": 340,
  "truncated": false, "error": null }
```

- **`cSource` 不随运行返回**（多数用户不看 C，单次可达数百 KB）——看 C 是
  主动动作，走 `POST /api/cgen`（见 5.3）；
- **输出顺序限制**：`stdout` / `stderr` 分字段保存（机器友好），但两者的
  **交错顺序不保留**——UI 合并展示时需标注"顺序可能与执行时不一致"；
- **超时被杀时 `exitCode` 为 `null`**（POSIX 信号码与 Windows 退出码语义不同，
  不让前端猜）；
- `output_limit` 时 `ok` 保持 `true`（部分输出对用户仍有调试价值），
  同时 `truncated:true`、`error:"output_limit"` 提示已截断；
- 失败形态：`ok:false` + `error` 分类枚举：
  `bad_request`（超限/非法 flag）/ `c_interop_disabled`（用户代码用 C 互操作）/
  `compile_error` / `compile_timeout` / `nonzero_exit`（程序非 0 退出）/
  `run_timeout` / `output_limit` / `rate_limited` / `internal`；
  编译诊断原文进 `stderr`，`error` 只给分类。

### 5.3 生成 C 的按需获取（内容哈希缓存）

`POST /api/cgen` body 同 `/api/run`（code + flags），返回缓存条目结构。

- **缓存键 = sha256(code + flags)**，命中直接返回，未命中才真正编译一次；
  **未命中同样必须走 5.4 的并发闸门**（满则 429）——防"狂点 C Tab"绕过并发限制；
- **缓存目录独立于沙箱**：放 `cache/cgen/`（不放 `sandbox/`——沙箱是一次性
  可丢目录且受定期清扫管理，缓存是长期共享数据，生命周期不同）；
- **并发写安全与原子替换**：同 key 并发 miss 用 per-key 锁（或锁文件）串行；
  落盘先写临时文件再 `rename`（原子替换）——防读到半写文件；
- `/api/run` 执行编译时**顺带写入同一缓存**——用户"运行后点开 C Tab"零额外
  编译成本；按 `cgenCacheMax`（条数）与 `cgenCacheMaxBytes`（总字节）双上限
  LRU 淘汰；
- **编译失败也有 C**：`tphp build` 先生成 C 再编译 C——`compile_error` 时
  C 仍可查看（对学习"我哪里生成错了"很有用），缓存该次产物与诊断；
- **缓存条目结构**：`{ cSource, stderr, compileOk, cTruncated }`（C 文本 +
  编译诊断 + 是否编译成功 + C 是否截断）——命中即返回整份结构（HTTP 200），不重编译；
- `cSource` 上限 256KB（超出截断并标 `cTruncated:true`——仅供阅读，不可再编译；
  截断回退不完整 UTF-8 尾字节，配置键 `cgenSourceLimitBytes`）；
- **落地细化（M2 已实现）**：
  - 缓存文件即 `<key>.json`（内容为整份 4 字段 JSON），命中快路径直接读文件返回；
    未命中进入 per-key 内存锁 → 锁内二次查缓存 → 仍未命中才申请并发闸门（满则
    HTTP 429 + `Retry-After: 2`，body 带 4 个基础字段与 `error:"rate_limited"`）；
  - 临时文件 `<key>.<seq>.tmp` + `MoveFileEx(REPLACE_EXISTING)`/`rename` 原子替换；
    单调递增 mtime 逻辑时钟（防同秒时间戳并列）驱动 LRU（条数与字节双上限裁剪）；
  - `compile_error` 与 `compile_timeout` 均缓存（C 编译阶段失败时 `build/app.c`
    已生成，`cSource` 非空；TP 前端类型检查失败不产 C，`cSource` 为空、`compileOk:false`）；
    `internal`（编译器无法启动等环境错误）与参数/互操作拒绝不缓存，HTTP 200 返回
    4 个基础字段并附 `error` 分类字段；
  - `/api/cgen` 与 `/api/run` 共用同一份 `code` 长度、`flags` 白名单与 C 互操作禁用校验。

### 5.4 运行链路（runner）

```text
POST /api/run
  1. 并发闸门（信号量，默认 2）——满则 429 + Retry-After: 2（不排队，
     前端提示稍后重试；排队需要等待页与会话状态，playground 收益低）
  2. 建沙箱目录 sandbox/<nanoid>/main.tp（写入用户代码）
  3. 编译：tphp build main.tp -o app --cc tcc
       · 超时 T_compile（默认 10s，tcc 本身很快，超时=异常代码防护）
       · 超时杀整棵进程树（自包含 `runner_proc.h`：Windows taskkill /T /F、
         POSIX 进程组 kill(-pid, SIGKILL)；不用 Os\Process 的全量临时文件
         模型——它会把死循环 print 读进内存且超时只杀直接子进程）
  4. 执行：./app（Windows: app.exe）
       · 超时 T_run（默认 5s）
       · stdout/stderr 各自上限 64KB（超出截断并 truncated:true）
       · 超时/非 0 退出均保留已产出的 stdout 原文（死循环前的 print
         是核心调试线索），stderr（运行期）并入运行输出尾部展示
  5. 编译产物写入 cgen 缓存（sha256(code+flags)，见 5.3）
  6. finally：整目录递归删除（无论成败）——**Windows 下被强杀的子进程可能
     短暂仍占 exe 句柄**：删除失败按 50ms/150ms/300ms 重试 3 次，仍失败则
     记警告日志并留给清扫兜底（不影响响应返回）
```

并发闸门实现：基于 `Threads\Mutex`（或原子计数 + CAS）维护
`activeCount` 与 `activeDirs` 集合——`activeCount` 供 `/healthz` 与闸门判断，
`activeDirs` 供清扫跳过（5.6），两者在同一锁内增删，天然无竞态。

关键决策：

- **编译器默认 tcc**（毫秒级编译，最贴合"在线跑"手感）；`--cc` 白名单可切
  gcc/clang 用于演示差异。
- **超时与进程树**：`Os\Process` 输出全量落临时文件且超时只杀直接子进程，
  故沙箱进程执行自包含在 `runner_proc.h`（管道非阻塞限长读取、固定内存上界、
  杀整棵进程树、stdin 重定向 NUL）。**超时保留 print 输出**依赖 TinyPHP 编译
  产物的 opt-in 环境变量开关 `TPHP_UNBUFFERED`（设置时 main 入口关闭 stdio
  缓冲；playground 后端启动时开启供沙箱子进程继承，否则 C 全缓冲会吃掉被杀
  进程最后的输出）。
- **编译器调用配置**：默认 `tphpBin="tphp"`、`tphpMain=""`；开发联调源码编译器
  时设 `tphpBin="php"`、`tphpMain="<TinyPHP>/main.php"`（runner 命令变为
  `[tphpBin, tphpMain, "build", ...]`）。后端路由注册与多文件编译显式列出
  `.`（目录输入自动收集后端根级 `.tp`；`tphp.json` 配置 `"ignore": ["examples/"]` 排除示例源文件，
  `tests/`、`scripts/` 由编译器默认忽略——TP 多文件无需逐个列出）。
- **每请求独立临时目录**：天然隔离文件副作用；结束后必删（防磁盘膨胀）。

### 5.5 沙箱与安全（分层路线）

| 层 | 机制 | 状态 |
| --- | --- | --- |
| L1 | 每请求临时目录 + 编译/执行双超时 + 输出截断 + 并发闸门 | **M1 即具备** |
| L2 | 进程资源限制：Linux 下 rlimit（CPU/地址空间/文件尺寸）、禁网络（编译与执行均在无代理环境） | M4 |
| L3 | **isolate**（已选定，与 v-playground 同款：`isolate --box-id=<id> --init` 建箱、cgroups 配额、mount 隔离；box-id 从池化空闲 id 取用） | **公网部署前必须** |

> **重要**：即便 L3 上了 isolate，**5.2.1 的 C 互操作禁用始终保留**（纵深
> 防御）；M1~M3 靠「C 互操作禁用 + 临时目录 + 双超时 + 截断 + 并发闸门」，
> 部署形态仍限内网/可信环境。isolate 部署注意：需要 Linux 内核 namespaces/
> cgroups 权限，Docker 容器形态下需在 compose 中开启对应权限（`privileged`
> 或所需 `cap_add` 与 cgroup 挂载），配置项中需设 isolate 可执行路径与 box
> 池范围。

### 5.6 防滥用

- IP 限流（滑动窗口，如 10 次/分钟，超限 429 + `Retry-After`）；
  **IP 取 `X-Forwarded-For` 首值**——反代（见第九节）部署下应用自身只看到
  回环地址，必须信任反代注入的头（trusted proxy 配置项控制是否采信）；
- 请求体上限（code ≤ 16KB）；
- 沙箱目录配额与定期清扫：兜底删除超过 1 小时的残留目录——**清扫只处理
  mtime 超限且不在"活跃运行集合"中的目录**（避免与正在执行的请求竞态，
  活跃集合由并发闸门维护，天然互斥）。

### 5.7 配置管理

全部运行参数集中一处（`playground.json`，env 同名变量覆盖——容器部署常用）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `port` | 8080 | 监听端口 |
| `compileTimeoutMs` / `runTimeoutMs` | 10000 / 5000 | 双超时 |
| `maxConcurrent` | 2 | 并发闸门 |
| `outputLimitBytes` | 65536 | 单流输出上限 |
| `codeLimitBytes` | 16384 | 请求代码上限 |
| `rateLimitPerMin` | 10 | 每 IP 每分钟次数 |
| `trustedProxy` | false | 是否采信 X-Forwarded-For |
| `cgenCacheMax` | 64 | C 生成缓存最大条数（LRU） |
| `cgenCacheMaxBytes` | 16777216 (16MB) | C 生成缓存总字节上限（LRU） |
| `cgenSourceLimitBytes` | 262144 (256KB) | 返回的 `cSource` 字节上限（仅供阅读） |

硬编码默认值兜底（配置文件缺失可跑），保证开箱即用。

### 5.8 可观测性

- **每请求一行结构化日志**：时间、IP、结果分类（ok/compile_error/…）、
  compileMs/runMs、沙箱 id、输出字节数——排障与容量规划的依据；
- `internal` 分类必带堆栈/编译器原始输出到日志（不回给客户端）；
- 前端状态栏显示 `playground v0.x · tphp <version>`（`/api/version`）。

## 六、前端设计

### 6.1 编辑器

- **CodeMirror 6**（`@codemirror/language` + `@codemirror/view` + `@codemirror/autocomplete`），
  `bun build` 打包为单文件 `assets/editor/editor.bundle.js`（源码 `tools/editor/src.js` + `lang.js`）。
- **轻量语法高亮（M3 已实现，按第十二节用户裁决精简）**：
  - 自定义 CM6 `StreamLanguage`（`tools/editor/lang.js` 纯高亮模块，无外部词表/JSON 依赖）——
    关键字与类型词对齐 TinyPHP 规范（参考 vscode-tinyphp 分类内联常量化），覆盖 name-first
    `$name: type`、函数名/类名/`->` 成员/`::` 常量、类型注解（含 `?T`、`!T`）、命名空间路径、
    heredoc/nowdoc 跨行状态、预处理指令与 `<头文件>`/`#[export]`、管道 `|>`、`..` 范围、
    `or`/`ERR`/`C_` 常量；字符串与注释内关键字不误判；排除规范外 `while`/`foreach`/`echo`/`switch` 关键字；
    配 `tokenTable` 精确映射 Lezer tags；
  - 基础编辑体验：行号、`//` 与 `/* */` 注释切换（`Ctrl+/`）、`closeBrackets`（`()`/`[]`/`{}`/
    引号自动闭合与成对删除，`brackets` 传开放括号字符串数组）、4 空格缩进与按 `{}` 层级缩进、括号匹配；
  - **不做自动补全弹窗、代码片段引擎与 info 文档面板**（`editor.bundle.js` 约 316KB）。
- 状态保存：localStorage 自动暂存（刷新不丢，300ms 防抖）。
- **分享的两层形态**：M3 = **纯前端 URL hash**（零后端、代码不进服务端）：
  - 编码格式：默认 `#s=` + base64url(deflate-raw(UTF-8 代码))，使用浏览器原生
    `CompressionStream`/`DecompressionStream('deflate-raw')`；不支持 `CompressionStream`
    的环境降级 `#u=` + 不压缩 base64url(UTF-8)；
  - 交互：顶栏「分享」按钮与 `Ctrl/Cmd+S` 调用同一 `shareCode()`（`window.tphpShareLink`），
    用 `history.replaceState` 更新地址栏，复制剪贴板（Clipboard API → `execCommand` 回退）；
    以状态栏 + 底部浮层 toast 反馈成功/警告/失败；
  - 还原优先级：冷启动有 `#s=`/`#u=` 时优先于 localStorage，**不在载入时写回覆盖**原有草稿
    （用户随后编辑才暂存）；无 hash 走 localStorage 草稿（无草稿载入 `hello` 示例）；
    运行期监听 `hashchange` 实时还原；还原始终为可编辑普通代码（可运行）；
  - **安全与限制（M3 已实现）**：解压流式计数上限 64KB（防压缩炸弹）、UTF-8 fatal 解码校验；
    损坏 hash 提示「无效或已损坏」并回退草稿/默认示例；**最终 URL 超过 2000 字符**时显示
    警告浮层（`warn` 样式，提示部分浏览器/网关可能截断、服务端短链将在 M4 提供）与状态栏提示，
    链接仍照常生成并复制。M4 再做服务端短链 `/api/share`（与 hash 并存，UI 默认 hash）。

### 6.2 页面交互（HTMX 与 fetch 分工）

- **职责边界**：HTMX 仅负责页面内的 HTML 片段加载（如帮助/关于侧栏片段）；
  所有 `/api/*` 的 JSON 交互统一用 **`fetch`**，不走 `hx-post`/`hx-get`
  （避免 HTMX 的 DOM swap 与 JSON 响应错配）；
- **示例切换**：`fetch('/api/example/:slug')` → JSON `{title, code, kind, desc}`
  → `editor.dispatch` 填入编辑器并切回编辑区视图；
- **display 类示例**：载入编辑器但设为**只读（`EditorState.readOnly`）**，
  编辑器顶部显示提示条「示例代码（仅展示，长驻服务不适合限时运行）」，
  提示条内放「**转为可编辑副本**」按钮——点击解除只读（代码就在编辑器里，
  不引入第二个 bny-code 展示区；转成副本后用户自行点运行属用户行为，
  超时由 5.4 兜底）；
- **运行按钮可用性**：display 只读态下运行按钮置灰并提示先转副本；
- 其余静态结构与组件全部走 bunny.ui 标签，不写自定义 CSS 布局（除分栏拖拽）。

### 6.3 资源

`assets/` 下自持：`bunny.css`、`bunny.js`（bunny.ui 构建产物拷贝）、
`editor.bundle.js`、`highlight`（bunny 的 bny-code 需要 highlight.js 时一并拷）。
不引 CDN（站点自包含，离线可跑）。

## 七、示例库

`examples/` 目录 + 白名单映射（web-site 模式，防路径穿越）：

| slug | 类别 | 内容 |
| --- | --- | --- |
| `hello` | 运行 | 最小 main + println（默认加载） |
| `types` | 运行 | 类型推导/name-first 声明语法速览 |
| `struct-class` | 运行 | struct/class、方法、链式 |
| `error-panic` | 运行 | `!T`、`or {}`、panic |
| `json` | 运行 | Json::encode/decode |
| `threads` | 运行 | Threads spawnDetached 计算型片段（须在超时内完成） |
| `http-server` | **展示** | Http\Web 最小服务器源码——**阻塞事件循环与"限时执行"模型根本矛盾**（`run()` 长驻，5s 必被杀、端口还会占用），**默认以只读 display 态载入编辑器**（见 6.2） |

**示例分两类（仅是示例的展示元信息，不是运行权限）**：
- `/api/run` 始终接受**任意用户代码**——它只校验 code 长度与 flags 白名单，
  **不存在"示例运行白名单"**；
- 白名单概念只属于 `GET /api/example/:slug`（slug → 文件路径的固定映射，
  防目录穿越）；
- 示例的 `kind` 只决定**载入页面时的默认状态**：`run` 正常可编辑可直接运行；
  `display` 载入为只读态并给提示（长驻服务直接跑也只会被 5s 超时杀掉、
  达不成演示目的），由用户显式点「转为可编辑副本」后自行运行。

每个示例 = `.tp` 源文件，**顶部元数据注释**约定：

```php
// @title: 最小 Hello
// @desc: 第一个 TinyPHP 程序：println 输出一行
// @kind: run            ← run | display
```

由脚本 `php tools/gen-examples.php` 解析生成 `examples/index.json`
（`{"examples":[{"slug","title","desc","kind"}, ...]}`，避免运行时扫目录；
后端启动时读入 `index.json` 建立 slug → 文件路径固定映射，并叠加
`^[a-z0-9][a-z0-9-]*$` 严格 slug 校验，未知 slug / `..` / 编码穿越一律 404）。

## 八、目录结构

```text
playground/
├── DESIGN.md              # 本稿
├── README.md              # 使用与部署说明
├── tphp.json              # 包清单（type: app）
├── playground.json        # 运行参数配置（5.7，可缺省用默认）
├── main.tp                # 入口：路由 + /api/run + /api/examples + 示例白名单
├── runner.tp              # 沙箱执行器（建目录/编译/执行/截断/清理/并发闸门/per-key 锁，L1）
├── cgen.tp                # /api/cgen 与 cgen 哈希缓存（原子替换 + LRU + 256KB 截断）
├── view/
│   └── index.html         # 单页（bunny.ui 组件 + 原生 select 下拉）
├── assets/
│   ├── bunny/             # bunny.css / bunny.js / 字体
│   ├── prismjs/           # prism.js / prism-c / prism.css（生成的 C 高亮）
│   ├── editor/            # editor.bundle.js（bun 打包，源码在 tools/editor/）
│   └── js/ css/           # playground.js / playground.css
├── examples/
│   ├── index.json         # 示例清单（脚本生成）
│   └── *.tp
├── tools/
│   ├── editor/            # CM6 装配源码（esbuild 入口）
│   └── gen-examples.php   # 扫 examples/ 生成 index.json
├── sandbox/               # 运行沙箱（.gitignore，运行期生成，可整目录清空）
├── cache/cgen/            # C 生成缓存（.gitignore，与沙箱分离、LRU 管理）
└── tests/                 # run 用例：API 契约 + runner 超时/截断
```

## 九、部署

- **单机**：`tphp build . -o playground` → 一个可执行文件 + `view/ assets/ examples/`
  目录（`examples/index.json` 与 `*.tp` 需随包，但经 `tphp.json` `ignore` 不参与编译输入）；
  需支持目录输入读取 `ignore` 的 TinyPHP 编译器（见 `doc/ops/compiler.md`）。
- **容器**：Dockerfile（基础镜像 + tcc/gcc + playground），`docker compose up`；
  M4 启用 isolate 时 compose 需配沙箱权限（见 5.5）。
- **反代**：前置 Nginx/Caddy 做 TLS 与静态资源缓存；应用自身只服务动态部分。

## 十、测试与验收

- **后端**（纳入 tests 套件风格）：
  - `/api/run` 契约：正常输出 / 编译错误进 `stderr` 且 `error=compile_error` /
    执行超时 `error=run_timeout` 且 `exitCode=null` 且**已 print 的部分 stdout
    保留** / 输出超限 `truncated=true` 且 `error=output_limit` /
    `code` >16KB 与非白名单 `flags`（含 `--cflag`）均 `bad_request`；
  - C 互操作禁用：用户代码含 `extern fn` / `#flag` / `#include` / `C_foo(`
    均拒绝（`c_interop_disabled`，不进入编译）；注释与字符串内的
    `"extern"`/`"#include"` 不误伤；`#if` 条件编译与标准库 `Json::` 正常使用；
  - `/api/cgen`（M2）：命中缓存不再编译（断言耗时或打桩计数）、同 key 并发
    miss 只编译一次且读到完整文件（原子 rename）、缓存满按 LRU 淘汰；
  - 并发与限流：闸门满返回 429 + `Retry-After`；`trustedProxy=true/false`
    下 `X-Forwarded-For` 采信与不采信的 IP 取值正确；清扫不删活跃目录
    与 `cache/`；
  - 进程树超时终止：用户代码 spawn 子进程并长驻，超时后无残留进程；
  - 示例白名单：未知 slug → 404，路径穿越 `../` → 404；`display` 类示例
    元信息 `kind` 返回正确；
- **前端**：手动清单（分栏/示例切换/三 Tab/移动端堆叠）+ 关键路径截图比对。
- **验收基线（M1，稳态）**：打开站点默认示例 → 点运行 → 稳态下 0.5s 内
  看到 `hi` 输出（首次运行含 tcc 冷启动，放宽到 2s）；
  改成语法错误 → 诊断 Tab 显示编译错误且 `sandbox/` 无残留。

## 十一、里程碑

| 里程碑 | 内容 | 依赖 |
| --- | --- | --- |
| **M1** | 单页 + CM6 编辑 + 运行 + 输出/诊断 + runner（L1 沙箱 + **C 互操作禁用**） | 无 |
| **M2** | 示例库、生成 C Tab、`--cc` 选择 UI、状态栏指标 | M1 |
| **M3** | 轻量语法高亮、localStorage/URL hash 分享（精简裁决见第十二节） | M2 |
| **M4** | isolate 沙箱、IP 限流与配额、服务端 `/api/share` 短链 | **公网部署前**（暂缓） |

> 进度：M1、M2、M3（轻量高亮 + URL 分享形态）已完成并收口；M4 按用户决定暂停（公网开放前须先完成 M4）。

## 十二、决策记录（已拍板）

1. **沙箱路线**：M4 采用 **isolate**（v-playground 同款），不用 Docker 作沙箱；
2. **编辑器**：**CodeMirror 6**；
3. **C 互操作安全**：**用户代码一律禁用 C 互操作**（`#include`/`#flag`/`#pkgconfig`/
   `extern`/`C_`），`--cflag` 不开放（见 5.2.1，M1 即实施）；
4. **部署形态**：**独立部署站点**（不挂到 web-site 子路由）。
5. **编辑器语法支持轻量化（2026-12-31 用户裁决）**：只保留轻量 TinyPHP 语法高亮与自动闭合
   括号/缩进等基础编辑能力，移除自动补全弹窗、代码片段/info 面板及词表提取脚本（`editor.bundle.js`
   由约 380KB 回落至约 316KB，降低维护面）；URL hash 分享保持不变；
6. **M4 节奏（2026-12-31 用户裁决）**：M4（isolate 沙箱、IP 限流与配额、服务端短链）**先暂停**，
   以当前内网/可信环境形态先行收口；后续公网开放前再恢复并完成 M4（调研结论：Linux 特权
   Docker 容器中 `ioi/isolate` 需 `isolate` 系统用户与 `/etc/subuid`、`/etc/subgid` 映射、`pkg-config` 与
   `linux-libc-dev`/`libsystemd-dev` 构建依赖；运行参数宜全用长选项等号形式，`--dir=<in>=<out>:rw`
   挂载沙箱目录，`--meta` 文件以 `status:TO`/`exitcode:` 区分超时与正常退出，默认不共享网络已实测生效）。
