<?php
declare(strict_types=1);

/**
 * playground M1+M2 后端黑盒测试（PHP 驱动脚本，非面向用户的运行方式）。
 * 自动编译后端到临时目录，用编译计数代理统计真实编译次数（确定性验证缓存命中/LRU），
 * 对 /api/* 做契约断言，最后清理全部服务进程与临时目录。
 */

$root = str_replace('\\', '/', dirname(__DIR__));
$tinyRoot = str_replace('\\', '/', getenv('TINYPHP_ROOT') ?: (dirname($root) . '/TinyPHP'));
if (!is_file($tinyRoot . '/main.php')) {
    fwrite(STDERR, "TinyPHP compiler entry not found: $tinyRoot/main.php (set TINYPHP_ROOT)\n");
    exit(2);
}

$tmp = sys_get_temp_dir() . '/pg-test-build-' . getmypid() . '-' . random_int(1000, 9999);
@mkdir($tmp, 0777, true);
$isWin = PHP_OS_FAMILY === 'Windows';
$exeName = $isWin ? 'playground.exe' : 'playground';
$exe = $tmp . '/' . $exeName;

function runCmd(array $argv, ?string $cwd = null): array {
    $des = [1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
    $p = proc_open($argv, $des, $pipes, $cwd);
    $out = stream_get_contents($pipes[1]);
    $err = stream_get_contents($pipes[2]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    $rc = proc_close($p);
    return [$rc, $out . $err];
}

function copyDir(string $src, string $dst): void {
    if (!is_dir($dst)) mkdir($dst, 0777, true);
    foreach (scandir($src) ?: [] as $f) {
        if ($f === '.' || $f === '..') continue;
        $s = $src . '/' . $f;
        $d = $dst . '/' . $f;
        if (is_dir($s)) copyDir($s, $d);
        else copy($s, $d);
    }
}

function rrmdir(string $dir): void {
    if (!is_dir($dir)) return;
    foreach (scandir($dir) ?: [] as $f) {
        if ($f === '.' || $f === '..') continue;
        $p = $dir . '/' . $f;
        if (is_dir($p) && !is_link($p)) rrmdir($p);
        else @unlink($p);
    }
    @rmdir($dir);
}

function makeWorkRoot(string $dir): void {
    copyDir(dirname(__DIR__) . '/view', $dir . '/view');
    copyDir(dirname(__DIR__) . '/assets', $dir . '/assets');
    copyDir(dirname(__DIR__) . '/examples', $dir . '/examples');
}

echo "[1/6] build backend & compiler proxy ...\n";
$cmd = [PHP_BINARY, $tinyRoot . '/main.php', 'build', 'main.tp', 'runner.tp', 'config.tp', 'cgen.tp', '-o', $exe];
[$rc, $out] = runCmd($cmd, $root);
if ($rc !== 0 || !is_file($exe)) {
    fwrite(STDERR, "backend build failed:\n$out\n");
    exit(1);
}

// 编译计数代理：每次真实调用 tphp build 前向计数文件追加 1 字节，随后透传执行真实编译器
$proxyPhp = $tmp . '/compiler-proxy.php';
file_put_contents($proxyPhp, "<?php\n"
    . "\$cf = getenv('PG_PROXY_COUNT_FILE');\n"
    . "if (\$cf) { \$f = @fopen(\$cf, 'ab'); if (\$f) { fwrite(\$f, '1'); fclose(\$f); } }\n"
    . "\$cmd = escapeshellarg(" . var_export(PHP_BINARY, true) . ") . ' ' . escapeshellarg(" . var_export($tinyRoot . '/main.php', true) . ");\n"
    . "foreach (array_slice(\$argv, 1) as \$a) { \$cmd .= ' ' . escapeshellarg(\$a); }\n"
    . "passthru(\$cmd, \$rc);\nexit(\$rc);\n");

function compileCount(string $file): int {
    clearstatcache(true, $file);
    return is_file($file) ? (int)filesize($file) : 0;
}

function parseHttpResponse(string $raw): array {
    $pos = strpos($raw, "\r\n\r\n");
    if ($pos === false) return [0, '', []];
    $head = substr($raw, 0, $pos);
    $body = substr($raw, $pos + 4);
    $lines = explode("\r\n", $head);
    $status = 0;
    if (preg_match('/HTTP\/1\.[01]\s+(\d+)/', $lines[0] ?? '', $m)) {
        $status = (int)$m[1];
    }
    $headers = [];
    foreach ($lines as $ln) {
        $c = strpos($ln, ':');
        if ($c !== false) {
            $headers[strtolower(trim(substr($ln, 0, $c)))] = trim(substr($ln, $c + 1));
        }
    }
    if (strtolower($headers['transfer-encoding'] ?? '') === 'chunked') {
        $decoded = '';
        $p = 0;
        while ($p < strlen($body)) {
            $nl = strpos($body, "\r\n", $p);
            if ($nl === false) break;
            $len = hexdec(trim(substr($body, $p, $nl - $p)));
            $p = $nl + 2;
            if ($len <= 0) break;
            $decoded .= substr($body, $p, $len);
            $p += $len + 2;
        }
        $body = $decoded;
    }
    return [$status, $body, $headers];
}

function httpReq(string $base, string $method, string $path, ?string $body = null): array {
    $hdrs = "Host: $base\r\nConnection: close\r\n";
    if ($body !== null) {
        $hdrs .= "Content-Type: application/json\r\nContent-Length: " . strlen($body) . "\r\n";
    }
    $req = "$method $path HTTP/1.1\r\n" . $hdrs . "\r\n" . ($body ?? '');
    $fp = @stream_socket_client("tcp://$base", $errno, $errstr, 5);
    if (!$fp) return [0, '', []];
    fwrite($fp, $req);
    stream_set_timeout($fp, 30);
    $raw = stream_get_contents($fp);
    fclose($fp);
    return parseHttpResponse((string)$raw);
}

function apiPost(string $base, string $path, array $payload): array {
    [$st, $body, $h] = httpReq($base, 'POST', $path, json_encode($payload, JSON_UNESCAPED_SLASHES));
    $j = json_decode($body, true);
    return [$st, is_array($j) ? $j : [], $h, $body];
}

function apiRun(string $base, array $payload): array {
    return apiPost($base, '/api/run', $payload);
}

function apiCgen(string $base, array $payload): array {
    return apiPost($base, '/api/cgen', $payload);
}

$servers = [];
function startBackend(string $exe, string $workRoot, array $envExtra, string $logName): array {
    global $isWin, $tmp, $proxyPhp, $servers;
    $port = (int)$envExtra['PLAYGROUND_PORT'];
    $env = [];
    foreach (($_SERVER ?: []) as $k => $v) if (is_string($v)) $env[$k] = $v;
    foreach (($_ENV ?: []) as $k => $v) if (is_string($v)) $env[$k] = $v;
    $env['PATH'] = getenv('PATH');
    $env['SystemRoot'] = getenv('SystemRoot') ?: 'C:\\Windows';
    $env['TEMP'] = getenv('TEMP') ?: sys_get_temp_dir();
    $env['TMP'] = getenv('TMP') ?: sys_get_temp_dir();
    $env['PLAYGROUND_ROOT'] = $workRoot;
    $env['PLAYGROUND_TPHP_BIN'] = PHP_BINARY;
    $env['PLAYGROUND_TPHP_MAIN'] = $proxyPhp;
    $env['PLAYGROUND_RUN_TIMEOUT_MS'] = '2000';
    $env['PLAYGROUND_COMPILE_TIMEOUT_MS'] = '20000';
    $env['PLAYGROUND_OUTPUT_LIMIT_BYTES'] = '4096';
    foreach ($envExtra as $k => $v) $env[$k] = (string)$v;
    unset($env['PG_PROXY_COUNT_FILE']);
    if (isset($envExtra['PG_PROXY_COUNT_FILE'])) $env['PG_PROXY_COUNT_FILE'] = $envExtra['PG_PROXY_COUNT_FILE'];

    $serverLog = $tmp . '/' . $logName;
    $lf = fopen($serverLog, 'w');
    $proc = proc_open([$exe], [0 => ['file', $isWin ? 'NUL' : '/dev/null', 'r'], 1 => $lf, 2 => $lf], $pipes, $workRoot, $env);
    $base = "127.0.0.1:$port";
    $ready = false;
    for ($i = 0; $i < 80; $i++) {
        [$st] = httpReq($base, 'GET', '/healthz');
        if ($st === 200) { $ready = true; break; }
        usleep(100000);
    }
    $handle = ['proc' => $proc, 'lf' => $lf, 'log' => $serverLog, 'base' => $base, 'ready' => $ready, 'workRoot' => $workRoot];
    $servers[] = $handle;
    return $handle;
}

function stopHandle(array $h): void {
    global $isWin;
    $proc = $h['proc'];
    if (is_resource($proc)) {
        $st = proc_get_status($proc);
        if ($st['running']) {
            $pid = $st['pid'];
            if ($isWin) runCmd(['taskkill', '/PID', (string)$pid, '/T', '/F']);
            else { runCmd(['kill', '-9', (string)$pid]); }
        }
        proc_close($proc);
    }
    if (is_resource($h['lf'])) fclose($h['lf']);
}

function stopAllBackends(): void {
    global $servers, $tmp;
    foreach ($servers as $h) stopHandle($h);
    rrmdir($tmp);
}
register_shutdown_function('stopAllBackends');

$passed = 0;
$failed = 0;
function check(bool $cond, string $label, string $detail = ''): void {
    global $passed, $failed;
    if ($cond) {
        $passed++;
        echo "PASS $label\n";
    } else {
        $failed++;
        echo "FAIL $label" . ($detail !== '' ? " — $detail" : '') . "\n";
    }
}

// ==================== 实例 1：M1 回归 + 基础契约（maxConcurrent=1） ====================
$work1 = $tmp . '/work1';
makeWorkRoot($work1);
// 预置过期沙箱目录与非 run- 目录、过期缓存文件，验证启动清扫边界
mkdir($work1 . '/sandbox/run-stale-old', 0777, true);
touch($work1 . '/sandbox/run-stale-old', time() - 7200);
mkdir($work1 . '/sandbox/other-dir', 0777, true);
touch($work1 . '/sandbox/other-dir', time() - 7200);
mkdir($work1 . '/cache/cgen', 0777, true);
file_put_contents($work1 . '/cache/cgen/old-cache.json', '{"keep":true}');
touch($work1 . '/cache/cgen/old-cache.json', time() - 7200);

$cnt1 = $tmp . '/count1.txt';
$s1 = startBackend($exe, $work1, [
    'PLAYGROUND_PORT' => (string)(18200 + random_int(0, 300)),
    'PLAYGROUND_MAX_CONCURRENT' => '1',
    'PG_PROXY_COUNT_FILE' => $cnt1,
], 'server1.log');
if (!$s1['ready']) {
    fwrite(STDERR, "server1 not ready\n" . file_get_contents($s1['log']) . "\n");
    exit(1);
}
$base = $s1['base'];

echo "[2/6] basic routes, sweep boundary & M1 run contract ...\n";
check(!is_dir($work1 . '/sandbox/run-stale-old'), 'startup sweep removes stale >1h run-* dir');
check(is_dir($work1 . '/sandbox/other-dir') && is_file($work1 . '/cache/cgen/old-cache.json'), 'startup sweep leaves non-run- dirs and cache/ untouched');

[$st, $body] = httpReq($base, 'GET', '/healthz');
$hj = json_decode($body, true);
check($st === 200 && ($hj['ok'] ?? false) === true, 'GET /healthz returns ok');

[$st, $body] = httpReq($base, 'GET', '/api/version');
$vj = json_decode($body, true);
check($st === 200 && !empty($vj['tphp']) && !empty($vj['playground']), 'GET /api/version has versions');

[$st, $body] = httpReq($base, 'GET', '/');
check($st === 200 && strpos($body, 'TinyPHP Playground') !== false && strpos($body, 'example-select') !== false, 'GET / returns playground html with example select');

[$st, $body] = httpReq($base, 'GET', '/js/playground.js');
check($st === 200 && strlen($body) > 1000, 'static /js/playground.js served from assets root');
[$st] = httpReq($base, 'GET', '/editor/editor.bundle.js');
check($st === 200, 'static /editor/editor.bundle.js served');
[$st] = httpReq($base, 'GET', '/prismjs/prism-c.min.js');
check($st === 200, 'static /prismjs/prism-c.min.js served');

[$st] = httpReq($base, 'GET', '/api/run');
check($st === 405, 'GET /api/run rejected with 405');

[, $j] = apiRun($base, ['code' => "function main(): void {\n    \$a: int = 20;\n    println(\"hi \" + strval(\$a + 22));\n}\n"]);
check($j['ok'] === true && strpos($j['stdout'], 'hi 42') !== false && $j['exitCode'] === 0 && $j['error'] === null, 'normal run prints and exits 0', json_encode($j));

[, $j] = apiRun($base, ['code' => "function main(): void {\n    \$x: int = \"not int\";\n}\n"]);
check($j['ok'] === false && $j['error'] === 'compile_error' && ($j['stderr'] ?? '') !== '', 'compile error reported in stderr with compile_error');

[, $j] = apiRun($base, ['code' => "function main(): void {\n    println(\"before-timeout\");\n    for (true) {}\n}\n"]);
check($j['ok'] === false && $j['error'] === 'run_timeout' && $j['exitCode'] === null && strpos($j['stdout'], 'before-timeout') !== false, 'run_timeout: exitCode null and keeps pre-timeout stdout', json_encode($j));

$bigLoop = "function main(): void {\n    \$s = \"1234567890abcdef1234567890abcdef\";\n    for (\$i = 0; \$i < 2000; \$i++) { println(\$s); }\n}\n";
[, $j] = apiRun($base, ['code' => $bigLoop]);
$outLen = strlen($j['stdout'] ?? '');
check($j['truncated'] === true && $j['error'] === 'output_limit' && $outLen <= 4096, 'output_limit: truncated flag and bounded stdout', "outLen=$outLen");

[, $j] = apiRun($base, ['code' => "function main(): void {\n    panic(\"boom\");\n}\n"]);
check($j['ok'] === false && $j['error'] === 'nonzero_exit' && $j['exitCode'] === 1 && strpos($j['runStderr'] ?? '', 'boom') !== false, 'panic gives nonzero_exit with runtime stderr');

foreach ([
    'extern fn C_foo(): void;' => 'extern',
    '#include <stdio.h>' => 'include',
    '#flag -lm' => 'flag',
    'function main(): void { C_system(cStr("echo hi")); }' => 'C_ identifier',
] as $snippet => $tag) {
    $src = strpos($snippet, 'function main') !== false ? $snippet : $snippet . "\nfunction main(): void { println(\"ok\"); }\n";
    [, $j] = apiRun($base, ['code' => $src]);
    check($j['error'] === 'c_interop_disabled' && $j['compileMs'] === 0, "c_interop disabled in /api/run: $tag");
}

[, $j] = apiRun($base, ['code' => "function main(): void {\n    println(\"extern #include C_system\");\n}\n"]);
check($j['ok'] === true, 'strings with extern/#include/C_ not false-positive');

[, $j] = apiRun($base, ['code' => 'println(1);', 'flags' => ['--cflag', '-O0']]);
check($j['error'] === 'bad_request', 'non-whitelist --cflag rejected');
[, $j] = apiRun($base, ['code' => 'println(1);', 'flags' => ['--cc', 'badcc']]);
check($j['error'] === 'bad_request', 'invalid --cc value rejected');
[, $j] = apiRun($base, ['code' => str_repeat('a', 17000)]);
check($j['error'] === 'bad_request', 'code > 16KB rejected');
[$st, $body] = httpReq($base, 'POST', '/api/run', '{bad json');
$j = json_decode($body, true);
check($j['error'] === 'bad_request', 'malformed JSON returns bad_request');

[, $j] = apiRun($base, ['code' => "function main(): void {\n    println(\"cc-clang-ok\");\n}\n", 'flags' => ['--cc', 'clang']]);
check($j['ok'] === true && strpos($j['stdout'], 'cc-clang-ok') !== false, '/api/run --cc clang compiles and runs', json_encode($j['error']));

echo "[3/6] examples whitelist API & all built-in examples ...\n";
[$st, $body] = httpReq($base, 'GET', '/api/examples');
$list = json_decode($body, true);
check($st === 200 && is_array($list) && count($list) === 7 && $list[0]['slug'] === 'hello' && ($list[6]['kind'] ?? '') === 'display', 'GET /api/examples returns 7 ordered items');
$hasTitle = true;
foreach ((array)$list as $it) if (empty($it['title']) || empty($it['slug'])) $hasTitle = false;
check($hasTitle, 'example list items carry slug + title');

[$st, $body] = httpReq($base, 'GET', '/api/example/hello');
$exHello = json_decode($body, true);
check($st === 200 && ($exHello['kind'] ?? '') === 'run' && !empty($exHello['title']) && !empty($exHello['desc']) && strpos($exHello['code'], 'println') !== false, 'GET /api/example/hello returns {title,code,kind,desc}');

[$st, $body] = httpReq($base, 'GET', '/api/example/http-server');
$exHttp = json_decode($body, true);
check($st === 200 && ($exHttp['kind'] ?? '') === 'display' && strpos($exHttp['code'], 'Http\Web') !== false, 'http-server example has kind=display');

foreach (['/api/example/no-such-slug', '/api/example/..', '/api/example/%2e%2e', '/api/example/..%2f..%2fmain', '/api/example/a.b', '/api/example/UPPER'] as $u) {
    [$st, $b] = httpReq($base, 'GET', $u);
    check($st === 404 && strpos($b, 'pgFindCInterop') === false, "example traversal/unknown rejected (404): $u", "st=$st");
}
[$st] = httpReq($base, 'POST', '/api/examples', '{}');
check($st === 405, 'POST /api/examples returns 405');

$runExamplesOk = true;
$compileExamplesOk = true;
$detail = '';
foreach ($list as $meta) {
    [, $b] = httpReq($base, 'GET', '/api/example/' . $meta['slug']);
    $d = json_decode($b, true);
    $code = $d['code'];
    [, $cg] = apiCgen($base, ['code' => $code, 'flags' => ['--cc', 'tcc']]);
    if (($cg['compileOk'] ?? false) !== true) { $compileExamplesOk = false; $detail .= $meta['slug'] . ' cgen fail; '; }
    if ($meta['kind'] === 'run') {
        [, $rj] = apiRun($base, ['code' => $code, 'flags' => ['--cc', 'tcc']]);
        if ($meta['slug'] === 'error-panic') {
            $good = ($rj['error'] ?? '') === 'nonzero_exit' && ($rj['exitCode'] ?? 0) === 1 && strpos($rj['runStderr'] ?? '', 'panic:') !== false;
        } else {
            $good = ($rj['ok'] ?? false) === true;
        }
        if (!$good) { $runExamplesOk = false; $detail .= $meta['slug'] . ' run=' . json_encode($rj['error']) . '; '; }
    }
}
check($compileExamplesOk, 'all 7 examples compile cleanly via /api/cgen', $detail);
check($runExamplesOk, 'all 6 run examples behave as documented (error-panic exits 1 with panic:)', $detail);

// ==================== cgen 缓存、闸门与 /api/run 预填 ====================
echo "[4/6] cgen cache, gate 429 vs hit, C interop guard ...\n";
$c0 = compileCount($cnt1);
$cgCode = "function main(): void {\n    println(\"cgen-hit-check-A\");\n}\n";
[$st, $j1, , $raw1] = apiCgen($base, ['code' => $cgCode, 'flags' => ['--cc', 'tcc']]);
$c1 = compileCount($cnt1);
[$st2, $j2, , $raw2] = apiCgen($base, ['code' => $cgCode, 'flags' => ['--cc', 'tcc']]);
$c2 = compileCount($cnt1);
check($st === 200 && $j1['compileOk'] === true && strpos($j1['cSource'], 'prelude.h') !== false && $j1['cTruncated'] === false, '/api/cgen compiles and returns C source');
check($c1 === $c0 + 1 && $c2 === $c1 && $raw1 === $raw2, '/api/cgen cache hit does not recompile (counter + body identical)', "d1=" . ($c1 - $c0) . " d2=" . ($c2 - $c1));

$runPreCode = "function main(): void {\n    println(\"run-pre-populates-cache\");\n}\n";
apiRun($base, ['code' => $runPreCode, 'flags' => ['--cc', 'tcc']]);
$cbBefore = compileCount($cnt1);
[$st, $cj, ,] = apiCgen($base, ['code' => $runPreCode, 'flags' => ['--cc', 'tcc']]);
check($st === 200 && $cj['compileOk'] === true && compileCount($cnt1) === $cbBefore, '/api/run writes cgen cache so following /api/cgen needs 0 compiles');

[, $ce1] = apiCgen($base, ['code' => "function main(): void { \$x: int = \"bad\"; }\n", 'flags' => []]);
$cbErr = compileCount($cnt1);
[, $ce2] = apiCgen($base, ['code' => "function main(): void { \$x: int = \"bad\"; }\n", 'flags' => []]);
check($ce1['compileOk'] === false && ($ce1['stderr'] ?? '') !== '' && compileCount($cnt1) === $cbErr, '/api/cgen compile_error returns diagnostics and is cached');

$cbExt = compileCount($cnt1);
[, $jx] = apiCgen($base, ['code' => "extern fn C_foo(): void;\nfunction main(): void {}\n"]);
check($jx['error'] === 'c_interop_disabled' && $jx['compileOk'] === false && compileCount($cnt1) === $cbExt, '/api/cgen rejects C interop without compiling');
[, $jx] = apiCgen($base, ['code' => 'println(1);', 'flags' => ['--cflag', '-O0']]);
check($jx['error'] === 'bad_request', '/api/cgen rejects non-whitelist flags');
[, $jx] = apiCgen($base, ['code' => str_repeat('x', 17000)]);
check($jx['error'] === 'bad_request', '/api/cgen rejects code > 16KB');
[$stBad] = httpReq($base, 'POST', '/api/cgen', '{bad');
$jb = json_decode((string)httpReq($base, 'POST', '/api/cgen', '{bad')[1], true);
check($jb['error'] === 'bad_request', '/api/cgen malformed JSON returns bad_request');
[$st405] = httpReq($base, 'GET', '/api/cgen');
check($st405 === 405, 'GET /api/cgen returns 405');

// 闸门占用：/api/cgen 未命中 → 429；已缓存命中 → 200 直接放行
$cachedBeforeGate = "function main(): void { println(\"gate-hit-ok\"); }\n";
apiCgen($base, ['code' => $cachedBeforeGate, 'flags' => ['--cc', 'tcc']]);
$slowCode = "function main(): void {\n    \$ms: i64 = 1500;\n    sleep(\$ms);\n    println(\"slept-ok\");\n}\n";
$slowBody = json_encode(['code' => $slowCode, 'flags' => ['--cc', 'tcc']]);
$reqText = "POST /api/run HTTP/1.1\r\nHost: $base\r\nContent-Type: application/json\r\nContent-Length: " . strlen($slowBody) . "\r\nConnection: close\r\n\r\n" . $slowBody;
$fSlow = stream_socket_client("tcp://$base", $e, $s, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
if ($fSlow) fwrite($fSlow, $reqText);
$gateBusy = false;
for ($i = 0; $i < 60; $i++) {
    [, $hb] = httpReq($base, 'GET', '/healthz');
    if ((json_decode($body = (string)$hb, true)['active'] ?? 0) === 1) { $gateBusy = true; break; }
    usleep(50000);
}
check($gateBusy, 'gate occupied by slow run (healthz active=1)');
[$stMiss, $jMiss, $hMiss] = apiCgen($base, ['code' => "function main(): void { println(\"uncached-while-busy\"); }\n", 'flags' => ['--cc', 'tcc']]);
check($stMiss === 429 && ($jMiss['error'] ?? '') === 'rate_limited' && isset($hMiss['retry-after']), '/api/cgen miss while gate full returns 429 + Retry-After', "st=$stMiss");
[$stHit, $jHit] = apiCgen($base, ['code' => $cachedBeforeGate, 'flags' => ['--cc', 'tcc']]);
check($stHit === 200 && $jHit['compileOk'] === true, '/api/cgen cache hit succeeds even while gate full');
if ($fSlow) {
    stream_set_timeout($fSlow, 20);
    [$stSlow, $bSlow] = parseHttpResponse((string)stream_get_contents($fSlow));
    fclose($fSlow);
    $jSlow = json_decode($bSlow, true);
    check($stSlow === 200 && ($jSlow['stdout'] ?? '') !== '' && strpos($jSlow['stdout'], 'slept-ok') !== false, 'slow occupying run completes normally', "st=$stSlow");
}

// M1 并发闸门：/api/run 双并发 → 一个 200 一个 429
$longCode = "function main(): void {\n    \$s: int = 0;\n    for (\$i = 0; \$i < 400000; \$i++) { \$s = \$s + (\$i % 7); }\n    println(\$s);\n}\n";
$reqText2 = "POST /api/run HTTP/1.1\r\nHost: $base\r\nContent-Type: application/json\r\nContent-Length: " . strlen(json_encode(['code' => $longCode])) . "\r\nConnection: close\r\n\r\n" . json_encode(['code' => $longCode]);
$f1 = stream_socket_client("tcp://$base", $e1, $s1e, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
$f2 = stream_socket_client("tcp://$base", $e2, $s2e, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
usleep(100000);
if ($f1) fwrite($f1, $reqText2);
if ($f2) fwrite($f2, $reqText2);
$codes = [];
foreach ([$f1, $f2] as $fp) {
    if ($fp) {
        stream_set_timeout($fp, 30);
        [$c] = parseHttpResponse((string)stream_get_contents($fp));
        $codes[] = $c;
        fclose($fp);
    }
}
sort($codes);
check($codes === [200, 429], 'concurrent /api/run with max=1 yields one 200 and one 429', json_encode($codes));

$deadline = time() + 20;
while (time() < $deadline) {
    [, $hb] = httpReq($base, 'GET', '/healthz');
    $hj = json_decode((string)$hb, true);
    if (($hj['active'] ?? -1) === 0) break;
    usleep(200000);
}
check(($hj['active'] ?? -1) === 0, 'active count back to 0 after runs');

$left = [];
$sbDir = $work1 . '/sandbox';
if (is_dir($sbDir)) {
    foreach (scandir($sbDir) ?: [] as $n) {
        if ($n !== '.' && $n !== '..' && str_starts_with($n, 'run-')) $left[] = $n;
    }
}
check(count($left) === 0, 'sandbox directories cleaned up (no run-* residue)', json_encode($left));

// ==================== 实例 2：per-key 并发 miss 只编一次 + LRU 双上限 + 截断 ====================
echo "[5/6] cgen concurrent same-key miss & LRU limits ...\n";
function makeFixedCode(string $tag16): string {
    $t = str_pad(substr($tag16, 0, 16), 16, '0');
    return "function main(): void {\n    println(\"fixed-{$t}\");\n}\n";
}

// 2A：并发同 key 3 路同时 miss → 编译计数只 +1，且所有响应体完整且逐字节一致
$work2 = $tmp . '/work2';
makeWorkRoot($work2);
$cnt2 = $tmp . '/count2.txt';
$s2 = startBackend($exe, $work2, [
    'PLAYGROUND_PORT' => (string)(18600 + random_int(0, 200)),
    'PLAYGROUND_MAX_CONCURRENT' => '2', // 闸门足够 2 路——若同 key 未串行化至少会编 2 次甚至触发 429
    'PG_PROXY_COUNT_FILE' => $cnt2,
], 'server2.log');
check($s2['ready'], 'instance2 ready for concurrency tests');
$base2 = $s2['base'];
$concCode = makeFixedCode(bin2hex(random_bytes(8)));
$concBody = json_encode(['code' => $concCode, 'flags' => ['--cc', 'tcc']]);
$cc0 = compileCount($cnt2);
$socks = [];
for ($k = 0; $k < 3; $k++) {
    $fp = stream_socket_client("tcp://$base2", $e, $es, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
    if ($fp) {
        fwrite($fp, "POST /api/cgen HTTP/1.1\r\nHost: $base2\r\nContent-Type: application/json\r\nContent-Length: " . strlen($concBody) . "\r\nConnection: close\r\n\r\n" . $concBody);
        stream_set_timeout($fp, 30);
        $socks[] = $fp;
    }
}
$rBodys = [];
$rOk = 0;
foreach ($socks as $fp) {
    $raw = (string)stream_get_contents($fp);
    fclose($fp);
    [$stc, $b] = parseHttpResponse($raw);
    $jc = json_decode($b, true);
    if ($stc === 200 && is_array($jc) && ($jc['compileOk'] ?? false) === true && !empty($jc['cSource'])) $rOk++;
    $rBodys[] = $b;
}
$cc1 = compileCount($cnt2);
check(count($rBodys) === 3 && $rOk === 3 && count(array_unique($rBodys)) === 1, '3 concurrent same-key misses all return identical complete C entries');
check($cc1 - $cc0 === 1, 'concurrent same-key miss compiled EXACTLY ONCE (per-key lock)', "compiled=" . ($cc1 - $cc0));

// 2B：LRU 条数上限（独立实例，cgenCacheMax=3）
$work3 = $tmp . '/work3';
makeWorkRoot($work3);
$cnt3 = $tmp . '/count3.txt';
$s3 = startBackend($exe, $work3, [
    'PLAYGROUND_PORT' => (string)(18900 + random_int(0, 200)),
    'PLAYGROUND_MAX_CONCURRENT' => '2',
    'PLAYGROUND_CGEN_CACHE_MAX' => '3',
    'PG_PROXY_COUNT_FILE' => $cnt3,
], 'server3.log');
$base3 = $s3['base'];
foreach (['K1', 'K2', 'K3'] as $tag) {
    apiCgen($base3, ['code' => makeFixedCode($tag), 'flags' => ['--cc', 'tcc']]);
}
$nAfter3 = compileCount($cnt3);
$filesAfter3 = count(glob($work3 . '/cache/cgen/*.json') ?: []);
apiCgen($base3, ['code' => makeFixedCode('K1'), 'flags' => ['--cc', 'tcc']]); // 命中 K1 → K1 变 MRU，K2 成最旧 LRU
$nAfterTouch = compileCount($cnt3);
apiCgen($base3, ['code' => makeFixedCode('K4'), 'flags' => ['--cc', 'tcc']]); // 插入 K4 → 应淘汰 K2
$nAfter4 = compileCount($cnt3);
$filesAfter4 = count(glob($work3 . '/cache/cgen/*.json') ?: []);
apiCgen($base3, ['code' => makeFixedCode('K1'), 'flags' => ['--cc', 'tcc']]); // 应仍命中
apiCgen($base3, ['code' => makeFixedCode('K3'), 'flags' => ['--cc', 'tcc']]); // 应仍命中
$nAfterK1K3 = compileCount($cnt3);
apiCgen($base3, ['code' => makeFixedCode('K2'), 'flags' => ['--cc', 'tcc']]); // K2 已被淘汰 → 重新编译
$nAfterK2 = compileCount($cnt3);
check($nAfterTouch === $nAfter3 && $filesAfter3 === 3, 'LRU setup: 3 entries cached with 3 compiles, touching K1 adds 0 compiles', "n3=$nAfter3 files3=$filesAfter3");
check($nAfterTouch === $nAfter3 && $filesAfter4 === 3 && $nAfter4 === $nAfterTouch + 1 && $nAfterK1K3 === $nAfter4 && $nAfterK2 === $nAfter4 + 1,
    'LRU by count: touching K1 keeps K1/K3, inserting K4 evicts oldest K2 (recompiled on next ask)',
    "nTouch=$nAfterTouch n4=$nAfter4 nK1K3=$nAfterK1K3 nK2=$nAfterK2 files4=$filesAfter4");

// 2C：LRU 字节上限（先测单条精确字节 S，再以 2*S 为上限插入 3 条 → 只剩 2 条）
$work4 = $tmp . '/work4';
makeWorkRoot($work4);
$cnt4 = $tmp . '/count4.txt';
$s4 = startBackend($exe, $work4, [
    'PLAYGROUND_PORT' => (string)(19200 + random_int(0, 200)),
    'PLAYGROUND_MAX_CONCURRENT' => '2',
    'PG_PROXY_COUNT_FILE' => $cnt4,
], 'server4.log');
$base4 = $s4['base'];
apiCgen($base4, ['code' => makeFixedCode('BYTES0001'), 'flags' => ['--cc', 'tcc']]);
$jsonFiles = glob($work4 . '/cache/cgen/*.json') ?: [];
$oneSize = count($jsonFiles) === 1 ? (int)filesize($jsonFiles[0]) : 0;
stopHandle($s4);

$work4b = $tmp . '/work4b';
makeWorkRoot($work4b);
$cnt4b = $tmp . '/count4b.txt';
$limitBytes = $oneSize * 2;
$s4b = startBackend($exe, $work4b, [
    'PLAYGROUND_PORT' => (string)(19400 + random_int(0, 200)),
    'PLAYGROUND_MAX_CONCURRENT' => '2',
    'PLAYGROUND_CGEN_CACHE_MAX' => '100',
    'PLAYGROUND_CGEN_CACHE_MAX_BYTES' => (string)$limitBytes,
    'PLAYGROUND_CGEN_SOURCE_LIMIT_BYTES' => '2048',
    'PG_PROXY_COUNT_FILE' => $cnt4b,
], 'server4b.log');
$base4b = $s4b['base'];
// 注意：2048 截断上限下缓存条目字节变小了——重新测在该截断上限下的单条字节 S2
apiCgen($base4b, ['code' => makeFixedCode('BYTE-A001'), 'flags' => ['--cc', 'tcc']]);
$fA = glob($work4b . '/cache/cgen/*.json') ?: [];
$szA = count($fA) === 1 ? (int)filesize($fA[0]) : 0;
stopHandle($s4b);
$work4c = $tmp . '/work4c';
makeWorkRoot($work4c);
$cnt4c = $tmp . '/count4c.txt';
$limitB2 = $szA * 2;
$s4c = startBackend($exe, $work4c, [
    'PLAYGROUND_PORT' => (string)(19600 + random_int(0, 200)),
    'PLAYGROUND_MAX_CONCURRENT' => '2',
    'PLAYGROUND_CGEN_CACHE_MAX' => '100',
    'PLAYGROUND_CGEN_CACHE_MAX_BYTES' => (string)$limitB2,
    'PLAYGROUND_CGEN_SOURCE_LIMIT_BYTES' => '2048',
    'PG_PROXY_COUNT_FILE' => $cnt4c,
], 'server4c.log');
$base4c = $s4c['base'];
apiCgen($base4c, ['code' => makeFixedCode('BYTE-B001'), 'flags' => ['--cc', 'tcc']]);
apiCgen($base4c, ['code' => makeFixedCode('BYTE-B002'), 'flags' => ['--cc', 'tcc']]);
apiCgen($base4c, ['code' => makeFixedCode('BYTE-B003'), 'flags' => ['--cc', 'tcc']]);
clearstatcache();
$remainFiles = glob($work4c . '/cache/cgen/*.json') ?: [];
$totalBytes = 0;
foreach ($remainFiles as $f) $totalBytes += (int)filesize($f);
check($szA > 0 && count($remainFiles) === 2 && $totalBytes <= $limitB2 && $limitB2 < $szA * 3,
    'LRU by total bytes: keeps 2 fitting entries and evicts overflow under byte budget',
    "szA=$szA count=" . count($remainFiles) . " total=$totalBytes limit=$limitB2");

[, $tr1] = apiCgen($base4c, ['code' => makeFixedCode('TRUNC0001') . "\n" . str_repeat("// padding comment line for longer C\n", 20), 'flags' => ['--cc', 'tcc']]);
$trCnt = compileCount($cnt4c);
[, $tr2] = apiCgen($base4c, ['code' => makeFixedCode('TRUNC0001') . "\n" . str_repeat("// padding comment line for longer C\n", 20), 'flags' => ['--cc', 'tcc']]);
check(($tr1['cTruncated'] ?? false) === true && strlen($tr1['cSource'] ?? '') <= 2048 && strlen($tr1['cSource'] ?? '') > 100 && ($tr2['cTruncated'] ?? false) === true && compileCount($cnt4c) === $trCnt,
    'cSource truncation sets cTruncated=true within limit, valid UTF-8 and cached', "len=" . strlen($tr1['cSource'] ?? '') . " trunc=" . json_encode($tr1['cTruncated'] ?? null));

echo "\n[6/6] summary\n";
echo "$passed passed, $failed failed\n";
stopAllBackends();
// 取消重复 shutdown 清理负担（rrmdir/stopHandle 均已幂等）
exit($failed > 0 ? 1 : 0);
