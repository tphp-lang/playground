/* playground 沙箱进程执行器（自包含 C 头，仅随 playground 后端编译）。
 *
 * 为什么不用 Os\Process：
 *  - Os\Process 把输出重定向到临时文件再全量读入内存，无字节上限——用户死循环
 *    print 5 秒会撑爆内存/磁盘；
 *  - 超时只终止直接子进程，编译器（tphp -> tcc）的孙进程可能残留。
 *
 * 本执行器特性：
 *  - 管道非阻塞流式读取：内存固定预分配 max_bytes，超出部分边读边丢弃并置
 *    truncated，内存与磁盘占用都有硬上界；
 *  - 超时杀整棵进程树（Windows taskkill /T /F + TerminateProcess；POSIX
 *    setpgid 独立进程组 + kill(-pid, SIGKILL)），不留孙进程；
 *  - 子进程 stdin 重定向到 NUL / /dev/null（立即 EOF，不阻塞服务器标准输入）；
 *  - 每次执行独立 ctx 句柄，多线程请求并发互不干扰；调用方负责 pg_args_free。
 *
 * 输出写入 <workdir>/.out 与 <workdir>/.err（各 ≤ max_bytes），随沙箱目录清理。
 */
#ifndef PG_RUNNER_PROC_H
#define PG_RUNNER_PROC_H

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <errno.h>

#ifdef _WIN32
#include <windows.h>
#else
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#include <time.h>
#include <sys/wait.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <dirent.h>
#include <pthread.h>
#include <poll.h>
#endif

typedef struct {
    char **args;
    int n;
    int cap;
} PgArgsCtx;

static void *pg_args_new(void) {
    PgArgsCtx *c = (PgArgsCtx *)calloc(1, sizeof(PgArgsCtx));
    if (c != NULL) {
        c->cap = 16;
        c->args = (char **)calloc((size_t)c->cap, sizeof(char *));
        if (c->args == NULL) { free(c); return NULL; }
    }
    return (void *)c;
}

static void pg_args_add(void *ctx, const char *s) {
    PgArgsCtx *c = (PgArgsCtx *)ctx;
    if (c == NULL || s == NULL || c->n >= 256) return;
    if (c->n + 1 >= c->cap) {
        int ncap = c->cap * 2;
        char **na = (char **)realloc(c->args, (size_t)ncap * sizeof(char *));
        if (na == NULL) return;
        for (int i = c->cap; i < ncap; i++) na[i] = NULL;
        c->args = na;
        c->cap = ncap;
    }
    size_t len = strlen(s);
    char *copy = (char *)malloc(len + 1);
    if (copy == NULL) return;
    memcpy(copy, s, len + 1);
    c->args[c->n++] = copy;
}

static void pg_args_free(void *ctx) {
    PgArgsCtx *c = (PgArgsCtx *)ctx;
    if (c == NULL) return;
    for (int i = 0; i < c->n; i++) free(c->args[i]);
    free(c->args);
    free(c);
}

static void pg_write_file(const char *dir, const char *name, const char *buf, size_t len) {
    size_t dl = strlen(dir);
    size_t nl = strlen(name);
    char *p = (char *)malloc(dl + nl + 2);
    if (p == NULL) return;
    memcpy(p, dir, dl);
    p[dl] = '/';
    memcpy(p + dl + 1, name, nl + 1);
    FILE *f = fopen(p, "wb");
    if (f != NULL) {
        if (len > 0) fwrite(buf, 1, len, f);
        fclose(f);
    }
    free(p);
}

static long long pg_now_ms(void) {
#ifdef _WIN32
    return (long long)GetTickCount();
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + (long long)(ts.tv_nsec / 1000000L);
#endif
}

static int pg_free_mb(const char *path) {
#ifdef _WIN32
    ULARGE_INTEGER freeBytes;
    if (GetDiskFreeSpaceExA(path, &freeBytes, NULL, NULL)) {
        return (int)(freeBytes.QuadPart / (1024ULL * 1024ULL));
    }
    return -1;
#else
    (void)path;
    return -1;
#endif
}

static int pg_seq(void) {
#ifdef _WIN32
    static volatile LONG counter = 1000;
    LONG c = InterlockedIncrement(&counter);
    unsigned long tick = (unsigned long)GetTickCount();
#else
    static pthread_mutex_t seq_mu = PTHREAD_MUTEX_INITIALIZER;
    static unsigned long counter = 1000;
    pthread_mutex_lock(&seq_mu);
    unsigned long c = ++counter;
    pthread_mutex_unlock(&seq_mu);
    unsigned long tick = (unsigned long)(time(NULL) * 1000UL);
#endif
    int v = (int)((tick * 131UL + (unsigned long)c * 7919UL) & 0x7fffffffUL);
    return v > 1000 ? v : v + 10000;
}

static void pg_enable_unbuffered_env(void) {
#ifdef _WIN32
    _putenv("TPHP_UNBUFFERED=1");
#else
    setenv("TPHP_UNBUFFERED", "1", 1);
#endif
}

static int pg_write_text(const char *path, const char *content) {
    FILE *f = fopen(path, "wb");
    if (f == NULL) return 0;
    size_t len = strlen(content);
    size_t w = len > 0 ? fwrite(content, 1, len, f) : 0;
    fclose(f);
    return (w == len) ? 1 : 0;
}

#ifdef _WIN32
static int pg_mkdir_p(const char *path) {
    size_t len = strlen(path);
    char *tmp = (char *)malloc(len + 2);
    if (!tmp) return 0;
    for (size_t i = 0; i <= len; i++) tmp[i] = path[i];
    for (size_t i = 0; tmp[i]; i++) if (tmp[i] == '\\') tmp[i] = '/';
    for (size_t i = 3; tmp[i]; i++) {
        if (tmp[i] == '/') {
            tmp[i] = '\0';
            CreateDirectoryA(tmp, NULL);
            tmp[i] = '/';
        }
    }
    BOOL ok = CreateDirectoryA(tmp, NULL);
    DWORD err = GetLastError();
    free(tmp);
    return (ok || err == ERROR_ALREADY_EXISTS) ? 1 : 0;
}
#else
static int pg_mkdir_p(const char *path) {
    size_t len = strlen(path);
    char *tmp = (char *)malloc(len + 2);
    if (!tmp) return 0;
    for (size_t i = 0; i <= len; i++) tmp[i] = path[i];
    for (size_t i = 1; tmp[i]; i++) {
        if (tmp[i] == '/') {
            tmp[i] = '\0';
            mkdir(tmp, 0755);
            tmp[i] = '/';
        }
    }
    int rc = mkdir(tmp, 0755);
    int ok = (rc == 0 || errno == EEXIST) ? 1 : 0;
    free(tmp);
    return ok;
}
#endif

static int pg_dir_age_sec(const char *path) {
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA info;
    if (!GetFileAttributesExA(path, GetFileExInfoStandard, &info)) return -1;
    unsigned long long ft = ((unsigned long long)info.ftLastWriteTime.dwHighDateTime << 32)
                          | (unsigned long long)info.ftLastWriteTime.dwLowDateTime;
    unsigned long long unixSec = ft / 10000000ULL - 11644473600ULL;
    long long nowSec = (long long)time(NULL);
    if (nowSec < (long long)unixSec) return 0;
    return (int)(nowSec - (long long)unixSec);
#else
    struct stat st;
    if (stat(path, &st) != 0) return -1;
    long long nowSec = (long long)time(NULL);
    if (nowSec < (long long)st.st_mtime) return 0;
    return (int)(nowSec - (long long)st.st_mtime);
#endif
}

static void pg_sleep_ms(int ms) {
    if (ms <= 0) return;
#ifdef _WIN32
    Sleep((DWORD)ms);
#else
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
#endif
}

static size_t pg_take_out(char *buf, size_t cur, size_t max, int *trunc,
                          const char *chunk, size_t got) {
    size_t room = (cur < max) ? (max - cur) : 0;
    size_t keep = got < room ? got : room;
    if (keep > 0) memcpy(buf + cur, chunk, keep);
    if (got > keep) *trunc = 1;
    return cur + keep;
}

#ifdef _WIN32
static void pg_win_kill_tree(HANDLE hProcess, DWORD pid) {
    char cmd[128];
    snprintf(cmd, sizeof(cmd), "taskkill /PID %lu /T /F >NUL 2>NUL", (unsigned long)pid);
    system(cmd);
    TerminateProcess(hProcess, 1);
}

/* MS C argv 引号转义：内部反斜杠仅在引号前翻倍，双引号转义为 \" */
static size_t pg_win_append_arg(char *dst, size_t pos, const char *arg) {
    dst[pos++] = '"';
    size_t n = strlen(arg);
    size_t slashes = 0;
    for (size_t i = 0; i < n; i++) {
        if (arg[i] == '\\') {
            slashes++;
        } else if (arg[i] == '"') {
            while (slashes-- > 0) dst[pos++] = '\\';
            slashes = 0;
            dst[pos++] = '\\';
            dst[pos++] = '"';
        } else {
            while (slashes-- > 0) dst[pos++] = '\\';
            slashes = 0;
            dst[pos++] = arg[i];
        }
    }
    while (slashes-- > 0) { dst[pos++] = '\\'; dst[pos++] = '\\'; }
    dst[pos++] = '"';
    dst[pos++] = ' ';
    return pos;
}
#endif

/* 返回值：0 正常退出；1 超时（已杀进程树）；2 启动失败 */
static int pg_run(void *ctx_ptr, const char *workdir, int timeout_ms, int max_bytes,
                  void *exit_p, void *out_trunc_p, void *err_trunc_p, void *run_ms_p) {
    int *exit_out = (int *)exit_p;
    int *out_trunc = (int *)out_trunc_p;
    int *err_trunc = (int *)err_trunc_p;
    int *run_ms_out = (int *)run_ms_p;
    if (max_bytes < 1024) max_bytes = 1024;
    char *outBuf = (char *)malloc((size_t)max_bytes + 1);
    char *errBuf = (char *)malloc((size_t)max_bytes + 1);
    *out_trunc = 0; *err_trunc = 0;
    *exit_out = -1;
    *run_ms_out = 0;
    if (outBuf == NULL || errBuf == NULL || ctx_ptr == NULL) {
        free(outBuf); free(errBuf);
        return 2;
    }
    PgArgsCtx *c = (PgArgsCtx *)ctx_ptr;
    if (c->n <= 0 || c->args[0] == NULL) {
        free(outBuf); free(errBuf);
        return 2;
    }
    size_t outN = 0, errN = 0;
    int oTrunc = 0, eTrunc = 0;
    int timedOut = 0;
    long long tStart = pg_now_ms();

#ifdef _WIN32
    HANDLE hNull = CreateFileA("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                               NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE rOut = NULL, wOut = NULL, rErr = NULL, wErr = NULL;
    if (!CreatePipe(&rOut, &wOut, &sa, 0) || !CreatePipe(&rErr, &wErr, &sa, 0)) {
        if (hNull != INVALID_HANDLE_VALUE) CloseHandle(hNull);
        free(outBuf); free(errBuf);
        return 2;
    }
    SetHandleInformation(rOut, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(rErr, HANDLE_FLAG_INHERIT, 0);

    size_t total = 64;
    for (int i = 0; i < c->n; i++) total += strlen(c->args[i]) * 2 + 4;
    char *cmdline = (char *)malloc(total);
    size_t pos = 0;
    if (cmdline == NULL) {
        CloseHandle(rOut); CloseHandle(wOut); CloseHandle(rErr); CloseHandle(wErr);
        if (hNull != INVALID_HANDLE_VALUE) CloseHandle(hNull);
        free(outBuf); free(errBuf);
        return 2;
    }
    for (int i = 0; i < c->n; i++) pos = pg_win_append_arg(cmdline, pos, c->args[i]);
    cmdline[pos] = '\0';

    STARTUPINFOA si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = (hNull != INVALID_HANDLE_VALUE) ? hNull : GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = wOut;
    si.hStdError = wErr;

    BOOL ok = CreateProcessA(NULL, cmdline, NULL, NULL, TRUE,
                             CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
                             NULL, (workdir != NULL && workdir[0] != '\0') ? workdir : NULL,
                             &si, &pi);
    free(cmdline);
    CloseHandle(wOut); CloseHandle(wErr);
    if (!ok) {
        CloseHandle(rOut); CloseHandle(rErr);
        if (hNull != INVALID_HANDLE_VALUE) CloseHandle(hNull);
        free(outBuf); free(errBuf);
        return 2;
    }

    int exited = 0;
    char chunk[4096];
    for (;;) {
        /* 每轮最多读 64KB 就回到检查点——防止高速输出时永远读不完管道、跳过超时检查 */
        for (int b = 0; b < 16; b++) {
            DWORD avail = 0, got = 0;
            if (!PeekNamedPipe(rOut, NULL, 0, NULL, &avail, NULL) || avail == 0) break;
            DWORD want = avail < sizeof(chunk) ? avail : (DWORD)sizeof(chunk);
            if (ReadFile(rOut, chunk, want, &got, NULL) && got > 0) {
                outN = pg_take_out(outBuf, outN, (size_t)max_bytes, &oTrunc, chunk, got);
            } else break;
        }
        for (int b = 0; b < 16; b++) {
            DWORD avail = 0, got = 0;
            if (!PeekNamedPipe(rErr, NULL, 0, NULL, &avail, NULL) || avail == 0) break;
            DWORD want = avail < sizeof(chunk) ? avail : (DWORD)sizeof(chunk);
            if (ReadFile(rErr, chunk, want, &got, NULL) && got > 0) {
                errN = pg_take_out(errBuf, errN, (size_t)max_bytes, &eTrunc, chunk, got);
            } else break;
        }
        if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0) {
            exited = 1;
            break;
        }
        if (timeout_ms > 0 && pg_now_ms() - tStart >= (long long)timeout_ms) {
            pg_win_kill_tree(pi.hProcess, pi.dwProcessId);
            timedOut = 1;
            WaitForSingleObject(pi.hProcess, 2000);
            break;
        }
        Sleep(10);
    }
    /* 收尾排空（非阻塞剩余字节） */
    for (int drain = 0; drain < 50; drain++) {
        DWORD avail = 0, got = 0;
        int did = 0;
        if (PeekNamedPipe(rOut, NULL, 0, NULL, &avail, NULL) && avail > 0) {
            DWORD want = avail < sizeof(chunk) ? avail : (DWORD)sizeof(chunk);
            if (ReadFile(rOut, chunk, want, &got, NULL) && got > 0) {
                outN = pg_take_out(outBuf, outN, (size_t)max_bytes, &oTrunc, chunk, got);
                did = 1;
            }
        }
        if (PeekNamedPipe(rErr, NULL, 0, NULL, &avail, NULL) && avail > 0) {
            DWORD want = avail < sizeof(chunk) ? avail : (DWORD)sizeof(chunk);
            if (ReadFile(rErr, chunk, want, &got, NULL) && got > 0) {
                errN = pg_take_out(errBuf, errN, (size_t)max_bytes, &eTrunc, chunk, got);
                did = 1;
            }
        }
        if (!did) break;
        Sleep(5);
    }

    if (!exited && !timedOut) {
        if (WaitForSingleObject(pi.hProcess, 2000) != WAIT_OBJECT_0) {
            TerminateProcess(pi.hProcess, 1);
            WaitForSingleObject(pi.hProcess, 1000);
        }
    }
    DWORD code = 1;
    if (GetExitCodeProcess(pi.hProcess, &code)) *exit_out = (int)code;
    if (timedOut) *exit_out = -1;

    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    CloseHandle(rOut);
    CloseHandle(rErr);
    if (hNull != INVALID_HANDLE_VALUE) CloseHandle(hNull);
#else
    int pOut[2] = { -1, -1 }, pErr[2] = { -1, -1 };
    if (pipe(pOut) != 0 || pipe(pErr) != 0) {
        free(outBuf); free(errBuf);
        return 2;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(pOut[0]); close(pOut[1]); close(pErr[0]); close(pErr[1]);
        free(outBuf); free(errBuf);
        return 2;
    }
    if (pid == 0) {
        setpgid(0, 0);
        if (workdir != NULL && workdir[0] != '\0') (void)chdir(workdir);
        int nd = open("/dev/null", O_RDONLY);
        if (nd >= 0) { dup2(nd, 0); }
        dup2(pOut[1], 1);
        dup2(pErr[1], 2);
        close(pOut[0]); close(pOut[1]); close(pErr[0]); close(pErr[1]);
        if (nd > 2) close(nd);
        c->args[c->n] = NULL;
        execvp(c->args[0], c->args);
        _exit(127);
    }
    setpgid(pid, pid);
    close(pOut[1]); close(pErr[1]);
    fcntl(pOut[0], F_SETFL, fcntl(pOut[0], F_GETFL, 0) | O_NONBLOCK);
    fcntl(pErr[0], F_SETFL, fcntl(pErr[0], F_GETFL, 0) | O_NONBLOCK);

    char chunk[4096];
    int status = 0, exited = 0;
    for (;;) {
        struct pollfd fds[2];
        fds[0].fd = pOut[0]; fds[0].events = POLLIN; fds[0].revents = 0;
        fds[1].fd = pErr[0]; fds[1].events = POLLIN; fds[1].revents = 0;
        poll(fds, 2, 20);
        for (int k = 0; k < 2; k++) {
            int fd = (k == 0) ? pOut[0] : pErr[0];
            for (int b = 0; b < 16; b++) {
                ssize_t r = read(fd, chunk, sizeof(chunk));
                if (r <= 0) break;
                if (k == 0) outN = pg_take_out(outBuf, outN, (size_t)max_bytes, &oTrunc, chunk, (size_t)r);
                else errN = pg_take_out(errBuf, errN, (size_t)max_bytes, &eTrunc, chunk, (size_t)r);
            }
        }
        pid_t w = waitpid(pid, &status, WNOHANG);
        if (w == pid) { exited = 1; break; }
        if (timeout_ms > 0 && pg_now_ms() - tStart >= (long long)timeout_ms) {
            kill(-pid, SIGKILL);
            kill(pid, SIGKILL);
            timedOut = 1;
            for (int i = 0; i < 50; i++) {
                if (waitpid(pid, &status, WNOHANG) == pid) { exited = 1; break; }
                struct timespec ts = { 0, 20000000L };
                nanosleep(&ts, NULL);
            }
            if (!exited) { waitpid(pid, &status, 0); exited = 1; }
            break;
        }
    }
    /* 非阻塞 drain 剩余管道字节 */
    for (int r2 = 0; r2 < 20; r2++) {
        int gotAny = 0;
        for (int k = 0; k < 2; k++) {
            int fd = (k == 0) ? pOut[0] : pErr[0];
            for (;;) {
                ssize_t r = read(fd, chunk, sizeof(chunk));
                if (r <= 0) break;
                gotAny = 1;
                if (k == 0) outN = pg_take_out(outBuf, outN, (size_t)max_bytes, &oTrunc, chunk, (size_t)r);
                else errN = pg_take_out(errBuf, errN, (size_t)max_bytes, &eTrunc, chunk, (size_t)r);
            }
        }
        if (!gotAny) break;
    }
    close(pOut[0]); close(pErr[0]);
    if (exited && !timedOut) {
        if (WIFEXITED(status)) *exit_out = WEXITSTATUS(status);
        else if (WIFSIGNALED(status)) *exit_out = 128 + WTERMSIG(status);
    }
#endif

    *out_trunc = oTrunc;
    *err_trunc = eTrunc;
    *run_ms_out = (int)(pg_now_ms() - tStart);
    pg_write_file(workdir, ".out", outBuf, outN);
    pg_write_file(workdir, ".err", errBuf, errN);
    free(outBuf);
    free(errBuf);
    return timedOut ? 1 : 0;
}

/* ==================== Cgen 缓存：原子替换与 LRU 维护 ====================
 * 以下三个接口约定由调用方（TP 侧 cacheMu 互斥锁）串行调用，
 * 保证 g_pg_lru_clock 单调时钟无需额外加锁即可严格递增。
 */

/* 原子替换：同目录临时文件 rename 到目标名（Windows 用 MoveFileEx 覆盖已有目标） */
static int pg_atomic_replace(const char *tmp_path, const char *dst_path) {
    if (tmp_path == NULL || dst_path == NULL) return 0;
#ifdef _WIN32
    return MoveFileExA(tmp_path, dst_path, MOVEFILE_REPLACE_EXISTING) ? 1 : 0;
#else
    return rename(tmp_path, dst_path) == 0 ? 1 : 0;
#endif
}

typedef struct {
    char name[512];
    long long mtime;
    long long size;
} PgCgenFile;

static long long pg_wall_ms(void) {
#ifdef _WIN32
    FILETIME ft;
    ULARGE_INTEGER u;
    GetSystemTimeAsFileTime(&ft);
    u.LowPart = ft.dwLowDateTime;
    u.HighPart = ft.dwHighDateTime;
    return (long long)(u.QuadPart / 10000ULL - 11644473600000ULL);
#else
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000LL + (long long)(tv.tv_usec / 1000);
#endif
}

static long long pg_ft_to_ms(DWORD hi, DWORD lo) {
    ULARGE_INTEGER u;
    u.HighPart = hi;
    u.LowPart = lo;
    return (long long)(u.QuadPart / 10000ULL - 11644473600000ULL);
}

static long long pg_get_mtime_ms(const char *path) {
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA info;
    if (!GetFileAttributesExA(path, GetFileExInfoStandard, &info)) return -1;
    return pg_ft_to_ms(info.ftLastWriteTime.dwHighDateTime, info.ftLastWriteTime.dwLowDateTime);
#else
    struct stat st;
    if (stat(path, &st) != 0) return -1;
#ifdef __APPLE__
    return (long long)st.st_mtimespec.tv_sec * 1000LL + (long long)(st.st_mtimespec.tv_nsec / 1000000L);
#else
    return (long long)st.st_mtim.tv_sec * 1000LL + (long long)(st.st_mtim.tv_nsec / 1000000L);
#endif
#endif
}

static void pg_set_mtime_ms(const char *path, long long ms) {
#ifdef _WIN32
    HANDLE h = CreateFileA(path, FILE_WRITE_ATTRIBUTES,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return;
    ULARGE_INTEGER u;
    u.QuadPart = (unsigned long long)(ms + 11644473600000LL) * 10000ULL;
    FILETIME ft;
    ft.dwLowDateTime = u.LowPart;
    ft.dwHighDateTime = u.HighPart;
    SetFileTime(h, NULL, NULL, &ft);
    CloseHandle(h);
#else
    struct timeval tv[2];
    tv[0].tv_sec = (time_t)(ms / 1000);
    tv[0].tv_usec = (suseconds_t)((ms % 1000) * 1000);
    tv[1] = tv[0];
    (void)utimes(path, tv);
#endif
}

static int pg_is_json_entry(const char *name) {
    size_t n = strlen(name);
    if (n < 6 || n >= 500) return 0;
    if (name[0] == '.') return 0;
    return strcmp(name + n - 5, ".json") == 0;
}

/* 扫描 cache/cgen 下 *.json 普通文件（结果 mtime 仅作初值参考） */
static void pg_scan_cgen(const char *dir, PgCgenFile **out_arr, int *out_count) {
    *out_arr = NULL;
    *out_count = 0;
    int cap = 128, n = 0;
    PgCgenFile *arr = (PgCgenFile *)malloc((size_t)cap * sizeof(PgCgenFile));
    if (arr == NULL) return;

#ifdef _WIN32
    size_t plen = strlen(dir) + 8;
    char *pat = (char *)malloc(plen);
    if (pat == NULL) { free(arr); return; }
    snprintf(pat, plen, "%s/*.json", dir);
    WIN32_FIND_DATAA fd;
    HANDLE h = FindFirstFileA(pat, &fd);
    free(pat);
    if (h != INVALID_HANDLE_VALUE) {
        do {
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
            if (!pg_is_json_entry(fd.cFileName)) continue;
            if (n >= cap) {
                cap *= 2;
                PgCgenFile *na = (PgCgenFile *)realloc(arr, (size_t)cap * sizeof(PgCgenFile));
                if (na == NULL) break;
                arr = na;
            }
            PgCgenFile *r = &arr[n];
            size_t nl = strlen(fd.cFileName);
            memcpy(r->name, fd.cFileName, nl + 1);
            r->mtime = pg_ft_to_ms(fd.ftLastWriteTime.dwHighDateTime, fd.ftLastWriteTime.dwLowDateTime);
            r->size = (long long)(((unsigned long long)fd.nFileSizeHigh << 32) | (unsigned long long)fd.nFileSizeLow);
            n++;
        } while (FindNextFileA(h, &fd));
        FindClose(h);
    }
#else
    DIR *dp = opendir(dir);
    if (dp != NULL) {
        struct dirent *de;
        while ((de = readdir(dp)) != NULL) {
            if (!pg_is_json_entry(de->d_name)) continue;
            char full[1024];
            int w = snprintf(full, sizeof(full), "%s/%s", dir, de->d_name);
            if (w <= 0 || (size_t)w >= sizeof(full)) continue;
            struct stat st;
            if (stat(full, &st) != 0 || !S_ISREG(st.st_mode)) continue;
            if (n >= cap) {
                cap *= 2;
                PgCgenFile *na = (PgCgenFile *)realloc(arr, (size_t)cap * sizeof(PgCgenFile));
                if (na == NULL) break;
                arr = na;
            }
            PgCgenFile *r = &arr[n];
            size_t nl = strlen(de->d_name);
            memcpy(r->name, de->d_name, nl + 1);
#ifdef __APPLE__
            r->mtime = (long long)st.st_mtimespec.tv_sec * 1000LL + (long long)(st.st_mtimespec.tv_nsec / 1000000L);
#else
            r->mtime = (long long)st.st_mtim.tv_sec * 1000LL + (long long)(st.st_mtim.tv_nsec / 1000000L);
#endif
            r->size = (long long)st.st_size;
            n++;
        }
        closedir(dp);
    }
#endif
    *out_arr = arr;
    *out_count = n;
}

static long long g_pg_lru_clock = 0;
static int g_pg_clock_ready = 0;

/* 首次调用时以「当前墙钟与目录内已有最大 mtime 的较大者」为基准，保证跨重启仍严格递增 */
static void pg_ensure_clock(const char *dir) {
    if (g_pg_clock_ready) return;
    long long mx = pg_wall_ms();
    PgCgenFile *arr = NULL;
    int n = 0;
    pg_scan_cgen(dir, &arr, &n);
    for (int i = 0; i < n; i++) {
        if (arr[i].mtime > mx) mx = arr[i].mtime;
    }
    free(arr);
    g_pg_lru_clock = mx;
    g_pg_clock_ready = 1;
}

/* 写入或命中后推进文件的 LRU 时间戳 */
static void pg_cache_touch(const char *dir, const char *path) {
    if (dir == NULL || path == NULL) return;
    pg_ensure_clock(dir);
    g_pg_lru_clock++;
    pg_set_mtime_ms(path, g_pg_lru_clock);
}

static int pg_cmp_cgen_file(const void *a, const void *b) {
    const PgCgenFile *fa = (const PgCgenFile *)a;
    const PgCgenFile *fb = (const PgCgenFile *)b;
    if (fa->mtime < fb->mtime) return -1;
    if (fa->mtime > fb->mtime) return 1;
    return strcmp(fa->name, fb->name);
}

/* 按 mtime 从旧到新淘汰，直到同时满足条数与总字节双上限；返回剩余条数 */
static int pg_cache_prune(const char *dir, int max_count, long long max_bytes) {
    if (dir == NULL) return 0;
    if (max_count < 1) max_count = 1;
    pg_ensure_clock(dir);
    PgCgenFile *arr = NULL;
    int n = 0;
    pg_scan_cgen(dir, &arr, &n);
    if (n <= 0) { free(arr); return 0; }
    qsort(arr, (size_t)n, sizeof(PgCgenFile), pg_cmp_cgen_file);

    long long total = 0;
    for (int i = 0; i < n; i++) total += arr[i].size;
    long long count = n;

    for (int i = 0; i < n && (count > (long long)max_count || total > max_bytes); i++) {
        char full[1024];
        int w = snprintf(full, sizeof(full), "%s/%s", dir, arr[i].name);
        if (w <= 0 || (size_t)w >= sizeof(full)) continue;
        if (remove(full) == 0 || errno == ENOENT) {
            total -= arr[i].size;
            count--;
        }
    }
    free(arr);
    return (int)count;
}

#endif /* PG_RUNNER_PROC_H */
