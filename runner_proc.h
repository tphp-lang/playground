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
#include <sys/statvfs.h>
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
    struct statvfs vfs;
    if (path != NULL && statvfs(path, &vfs) == 0) {
        unsigned long long bytes = (unsigned long long)vfs.f_bavail * (unsigned long long)vfs.f_frsize;
        return (int)(bytes / (1024ULL * 1024ULL));
    }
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

static int pg_wall_sec(void) {
    return (int)time(NULL);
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
    int pOut[2] = { -1, -1 }, pErr[2] = { -1, -1 }, pExec[2] = { -1, -1 };
    if (pipe(pOut) != 0 || pipe(pErr) != 0 || pipe(pExec) != 0) {
        free(outBuf); free(errBuf);
        return 2;
    }
    /* FD_CLOEXEC：execvp 成功时内核自动关闭写端，父进程读到 EOF；失败时子进程写入 errno */
    (void)fcntl(pExec[1], F_SETFD, FD_CLOEXEC);
    pid_t pid = fork();
    if (pid < 0) {
        close(pOut[0]); close(pOut[1]); close(pErr[0]); close(pErr[1]); close(pExec[0]); close(pExec[1]);
        free(outBuf); free(errBuf);
        return 2;
    }
    if (pid == 0) {
        close(pExec[0]);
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
        /* execvp 失败：仅使用无锁 write 写错误说明到 stderr 与 exec 回报管道 */
        int execErr = errno;
        static const char msg1[] = "exec failed for '";
        static const char msg2[] = "' (command not found or not executable in PATH)";
        (void)write(2, msg1, sizeof(msg1) - 1);
        (void)write(2, c->args[0], strlen(c->args[0]));
        (void)write(2, msg2, sizeof(msg2) - 1);
        (void)write(pExec[1], &execErr, sizeof(execErr));
        _exit(127);
    }
    setpgid(pid, pid);
    close(pOut[1]); close(pErr[1]); close(pExec[1]);
    int execErr = 0;
    ssize_t execRead = read(pExec[0], &execErr, sizeof(execErr));
    close(pExec[0]);
    if (execRead == (ssize_t)sizeof(execErr)) {
        /* 子进程 exec 失败：先回收子进程（其退出会自动关闭管道写端），再读净管道内 stderr 文本 */
        int st0 = 0;
        while (waitpid(pid, &st0, 0) < 0 && errno == EINTR) {}
        close(pOut[0]);
        char errChunk[2048];
        for (;;) {
            ssize_t r = read(pErr[0], errChunk, sizeof(errChunk));
            if (r <= 0) break;
            if (errN < (size_t)max_bytes) {
                size_t room = (size_t)max_bytes - errN;
                size_t keep = (size_t)r < room ? (size_t)r : room;
                memcpy(errBuf + errN, errChunk, keep);
                errN += keep;
            }
        }
        close(pErr[0]);
        *exit_out = -1;
        pg_write_file(workdir, ".out", outBuf, outN);
        pg_write_file(workdir, ".err", errBuf, errN);
        free(outBuf); free(errBuf);
        return 2;
    }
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

#endif /* PG_RUNNER_PROC_H */
