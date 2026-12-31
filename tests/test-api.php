<?php
declare(strict_types=1);

/**
 * playground 后端黑盒测试（PHP 驱动脚本，非面向用户的运行方式）。
 * 自动用目录输入（tphp build .）编译后端到临时目录，验证运行契约、L1 沙箱、并发闸门与示例白名单。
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

echo "[1/4] build backend via directory input (tphp build .) ...\n";
[$rc, $out] = runCmd([PHP_BINARY, $tinyRoot . '/main.php', 'build', '.', '-o', $exe], $root);
if ($rc !== 0 || !is_file($exe)) {
    fwrite(STDERR, "backend build failed:\n$out\n");
    exit(1);
}

$workRoot = $tmp . '/work';
copyDir($root . '/view', $workRoot . '/view');
copyDir($root . '/assets', $workRoot . '/assets');
copyDir($root . '/examples', $workRoot . '/examples');

// 预置过期沙箱目录与活跃示例隔离：验证启动清扫只删过期 run-* 目录
mkdir($workRoot . '/sandbox/run-stale-old', 0777, true);
touch($workRoot . '/sandbox/run-stale-old', time() - 7200);
mkdir($workRoot . '/sandbox/other-dir', 0777, true);
touch($workRoot . '/sandbox/other-dir', time() - 7200);

$port = 18200 + random_int(0, 300);
$base = "127.0.0.1:$port";
$env = array_merge($_SERVER ?: [], $_ENV ?: []);
foreach ($env as $k => $v) if (!is_string($v)) unset($env[$k]);
$env['PLAYGROUND_PORT'] = (string)$port;
$env['PLAYGROUND_ROOT'] = $workRoot;
$env['PLAYGROUND_TPHP_BIN'] = PHP_BINARY;
$env['PLAYGROUND_TPHP_MAIN'] = $tinyRoot . '/main.php';
$env['PLAYGROUND_RUN_TIMEOUT_MS'] = '2000';
$env['PLAYGROUND_COMPILE_TIMEOUT_MS'] = '20000';
$env['PLAYGROUND_OUTPUT_LIMIT_BYTES'] = '4096';
$env['PLAYGROUND_MAX_CONCURRENT'] = '1';

$serverLog = $tmp . '/server.log';
$lf = fopen($serverLog, 'w');
$proc = proc_open([$exe], [0 => ['file', $isWin ? 'NUL' : '/dev/null', 'r'], 1 => $lf, 2 => $lf], $pipes, $workRoot, $env);

$stopServer = function () use (&$proc, $lf, $isWin, $tmp) {
    if (is_resource($proc)) {
        $st = proc_get_status($proc);
        if ($st['running']) {
            $pid = $st['pid'];
            if ($isWin) runCmd(['taskkill', '/PID', (string)$pid, '/T', '/F']);
            else runCmd(['kill', '-9', (string)$pid]);
        }
        proc_close($proc);
    }
    if (is_resource($lf)) fclose($lf);
    rrmdir($tmp);
};
register_shutdown_function($stopServer);

function parseHttpResponse(string $raw): array {
    $pos = strpos($raw, "\r\n\r\n");
    if ($pos === false) return [0, '', []];
    $head = substr($raw, 0, $pos);
    $body = substr($raw, $pos + 4);
    $lines = explode("\r\n", $head);
    $status = 0;
    if (preg_match('/HTTP\/1\.[01]\s+(\d+)/', $lines[0] ?? '', $m)) $status = (int)$m[1];
    $headers = [];
    foreach ($lines as $ln) {
        $c = strpos($ln, ':');
        if ($c !== false) $headers[strtolower(trim(substr($ln, 0, $c)))] = trim(substr($ln, $c + 1));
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

function apiRun(string $base, array $payload): array {
    [$st, $body, $h] = httpReq($base, 'POST', '/api/run', json_encode($payload, JSON_UNESCAPED_SLASHES));
    $j = json_decode($body, true);
    return [$st, is_array($j) ? $j : [], $h];
}

$ready = false;
for ($i = 0; $i < 80; $i++) {
    [$st] = httpReq($base, 'GET', '/healthz');
    if ($st === 200) { $ready = true; break; }
    usleep(100000);
}
if (!$ready) {
    fwrite(STDERR, "server did not become ready\n" . file_get_contents($serverLog) . "\n");
    exit(1);
}

$passed = 0;
$failed = 0;
function check(bool $cond, string $label, string $detail = ''): void {
    global $passed, $failed;
    if ($cond) { $passed++; echo "PASS $label\n"; }
    else { $failed++; echo "FAIL $label" . ($detail !== '' ? " — $detail" : '') . "\n"; }
}

echo "[2/4] routes & removed-entry checks ...\n";
check(!is_dir($workRoot . '/sandbox/run-stale-old') && is_dir($workRoot . '/sandbox/other-dir'), 'startup sweep removes stale run-* only');

[, $b] = httpReq($base, 'GET', '/healthz');
$hj = json_decode($b, true);
check(($hj['ok'] ?? false) === true, 'GET /healthz returns ok');

[, $b] = httpReq($base, 'GET', '/api/version');
$vj = json_decode($b, true);
check(!empty($vj['tphp']) && !empty($vj['playground']), 'GET /api/version has versions');

[$st, $b, $h] = httpReq($base, 'GET', '/');
check($st === 200 && strpos($b, 'TinyPHP Playground') !== false && strpos($b, 'example-select') !== false, 'GET / returns playground html with example select');
check(strpos($b, 'cc-select') === false && strpos($b, 'pane-c') === false && strpos($b, 'prism') === false, 'HTML has NO compiler dropdown and NO generated-C pane/prism');
check(strpos($b, '__PG_BUST__') === false && preg_match('#/js/playground\\.js\\?v=\\d+#', $b) === 1 && strpos($h['cache-control'] ?? '', 'no-cache') !== false, 'HTML asset URLs carry cache-busting ?v= and Cache-Control no-cache');

[, $b, $h] = httpReq($base, 'GET', '/js/playground.js?v=12345');
check(strpos($b, '/api/cgen') === false && strpos($b, 'cc-select') === false && strpos($h['cache-control'] ?? '', 'no-cache') !== false && strpos($h['content-type'] ?? '', 'javascript') !== false, 'playground.js (with ?v= query) served fresh JS with no-cache');
[, , $hb] = httpReq($base, 'GET', '/editor/editor.bundle.js?v=12345');
check(strpos($hb['cache-control'] ?? '', 'no-cache') !== false && strpos($hb['content-type'] ?? '', 'javascript') !== false, 'editor.bundle.js (with ?v= query) served as JS with no-cache');
[$st] = httpReq($base, 'GET', '/prismjs/prism.js');
check($st === 404, 'removed prism asset returns 404');
[$st] = httpReq($base, 'GET', '/api/cgen');
check($st === 404, 'removed /api/cgen route returns 404');

[$st] = httpReq($base, 'GET', '/api/run');
check($st === 405, 'GET /api/run rejected with 405');

echo "[3/4] run contract & C interop guard ...\n";
[, $j] = apiRun($base, ['code' => "function main(): void {\n    \$a: int = 20;\n    println(\"hi \" + strval(\$a + 22));\n}\n"]);
check($j['ok'] === true && strpos($j['stdout'], 'hi 42') !== false && $j['exitCode'] === 0 && $j['error'] === null, 'normal run prints and exits 0', json_encode($j));

[, $j] = apiRun($base, ['code' => "function main(): void {\n    \$x: int = \"not int\";\n}\n"]);
check($j['ok'] === false && $j['error'] === 'compile_error' && ($j['stderr'] ?? '') !== '', 'compile error reported in stderr with compile_error');

[, $j] = apiRun($base, ['code' => "function main(): void {\n    println(\"before-timeout\");\n    for (true) {}\n}\n"]);
check($j['ok'] === false && $j['error'] === 'run_timeout' && $j['exitCode'] === null && strpos($j['stdout'], 'before-timeout') !== false, 'run_timeout: exitCode null and keeps pre-timeout stdout');

$bigLoop = "function main(): void {\n    \$s = \"1234567890abcdef1234567890abcdef\";\n    for (\$i = 0; \$i < 2000; \$i++) { println(\$s); }\n}\n";
[, $j] = apiRun($base, ['code' => $bigLoop]);
$outLen = strlen($j['stdout'] ?? '');
check($j['truncated'] === true && $j['error'] === 'output_limit' && $outLen <= 4096, 'output_limit: truncated flag and bounded stdout', "outLen=$outLen");

[, $j] = apiRun($base, ['code' => "function main(): void {\n    panic(\"boom\");\n}\n"]);
check($j['ok'] === false && $j['error'] === 'nonzero_exit' && $j['exitCode'] === 1 && strpos($j['runStderr'] ?? '', 'boom') !== false, 'panic gives nonzero_exit with runtime stderr');

foreach (['extern fn C_foo(): void;', '#include <stdio.h>', '#flag -lm', 'function main(): void { C_system(cStr("echo hi")); }'] as $snippet) {
    $src = strpos($snippet, 'function main') !== false ? $snippet : $snippet . "\nfunction main(): void { println(\"ok\"); }\n";
    [, $j] = apiRun($base, ['code' => $src]);
    check($j['error'] === 'c_interop_disabled' && $j['compileMs'] === 0, 'c_interop disabled snippet: ' . substr($snippet, 0, 18));
}

[, $j] = apiRun($base, ['code' => "function main(): void {\n    println(\"extern #include C_system\");\n}\n"]);
check($j['ok'] === true, 'strings with extern/#include/C_ not false-positive');

[, $j] = apiRun($base, ['code' => 'println(1);', 'flags' => ['--cflag', '-O0']]);
check($j['error'] === 'bad_request', 'non-whitelist --cflag rejected');
[, $j] = apiRun($base, ['code' => 'println(1);', 'flags' => ['--cc', 'badcc']]);
check($j['error'] === 'bad_request', 'invalid --cc value rejected');
[, $j] = apiRun($base, ['code' => str_repeat('a', 17000)]);
check($j['error'] === 'bad_request', 'code > 16KB rejected');
[, $b] = httpReq($base, 'POST', '/api/run', '{bad json');
$j = json_decode($b, true);
check($j['error'] === 'bad_request', 'malformed JSON returns bad_request');

// 编译器命令不可启动（非 PATH 内有效程序）时返回明确诊断，不静默空白
$badPort = $port + 7;
$envBad = $env;
$envBad['PLAYGROUND_PORT'] = (string)$badPort;
$envBad['PLAYGROUND_TPHP_BIN'] = $tmp . '/nonexistent-tphp-compiler.exe';
$badLog = $tmp . '/server-bad.log';
$lfBad = fopen($badLog, 'w');
$procBad = proc_open([$exe], [0 => ['file', $isWin ? 'NUL' : '/dev/null', 'r'], 1 => $lfBad, 2 => $lfBad], $pipesBad, $workRoot, $envBad);
for ($i = 0; $i < 50; $i++) {
    [$st] = httpReq("127.0.0.1:$badPort", 'GET', '/healthz');
    if ($st === 200) break;
    usleep(100000);
}
[, $jBad] = apiRun("127.0.0.1:$badPort", ['code' => 'function main(): void { println("x"); }']);
check(($jBad['error'] ?? '') === 'internal' && ($jBad['diag'] ?? $jBad['stderr'] ?? '') !== '' && strlen($jBad['stderr'] ?? '') > 0, 'missing compiler binary gives internal error with non-empty diagnostic text', json_encode($jBad));
if (is_resource($procBad)) {
    $stB = proc_get_status($procBad);
    if ($stB['running']) {
        if ($isWin) runCmd(['taskkill', '/PID', (string)$stB['pid'], '/T', '/F']);
        else runCmd(['kill', '-9', (string)$stB['pid']]);
    }
    proc_close($procBad);
}
if (is_resource($lfBad)) fclose($lfBad);

echo "[4/4] examples whitelist & concurrency gate ...\n";
[$st, $b] = httpReq($base, 'GET', '/api/examples');
$list = json_decode($b, true);
check($st === 200 && is_array($list) && count($list) === 7 && $list[0]['slug'] === 'hello' && ($list[6]['kind'] ?? '') === 'display', 'GET /api/examples returns 7 ordered items');

[, $b] = httpReq($base, 'GET', '/api/example/http-server');
$exHttp = json_decode($b, true);
check(($exHttp['kind'] ?? '') === 'display' && strpos($exHttp['code'], 'Http\Web') !== false, 'http-server example kind=display');

foreach (['/api/example/no-such-slug', '/api/example/..', '/api/example/%2e%2e', '/api/example/..%2f..%2fmain', '/api/example/a.b'] as $u) {
    [$st, $b] = httpReq($base, 'GET', $u);
    check($st === 404, "example slug rejected 404: $u");
}

$runOk = true;
foreach ($list as $meta) {
    if ($meta['kind'] !== 'run') continue;
    [, $b] = httpReq($base, 'GET', '/api/example/' . $meta['slug']);
    $code = json_decode($b, true)['code'];
    [, $rj] = apiRun($base, ['code' => $code]);
    $good = $meta['slug'] === 'error-panic'
        ? (($rj['error'] ?? '') === 'nonzero_exit' && ($rj['exitCode'] ?? 0) === 1)
        : (($rj['ok'] ?? false) === true);
    if (!$good) $runOk = false;
}
check($runOk, 'all 6 run examples behave as expected via /api/run');

// display 类 http-server 用编译器直接验证可编译（不通过 API 运行长驻服务）
@mkdir($tmp . '/exhttp');
copy($root . '/examples/http-server.tp', $tmp . '/exhttp/main.tp');
[$erc] = runCmd([PHP_BINARY, $tinyRoot . '/main.php', 'build', 'main.tp', '-o', $tmp . '/exhttp/app.exe'], $tmp . '/exhttp');
check($erc === 0 && is_file($tmp . '/exhttp/app.exe'), 'display example http-server compiles cleanly');

// 并发闸门（maxConcurrent=1）：两个慢请求，一个 200 一个 429
$slowCode = "function main(): void {\n    \$ms: i64 = 900;\n    sleep(\$ms);\n    println(\"slept\");\n}\n";
$sb = json_encode(['code' => $slowCode]);
$reqText = "POST /api/run HTTP/1.1\r\nHost: $base\r\nContent-Type: application/json\r\nContent-Length: " . strlen($sb) . "\r\nConnection: close\r\n\r\n" . $sb;
$f1 = stream_socket_client("tcp://$base", $e1, $s1, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
$f2 = stream_socket_client("tcp://$base", $e2, $s2, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
usleep(100000);
if ($f1) fwrite($f1, $reqText);
if ($f2) fwrite($f2, $reqText);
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

$left = [];
$sbDir = $workRoot . '/sandbox';
if (is_dir($sbDir)) {
    foreach (scandir($sbDir) ?: [] as $n) {
        if ($n !== '.' && $n !== '..' && str_starts_with($n, 'run-')) $left[] = $n;
    }
}
check(count($left) === 0, 'sandbox directories cleaned up (no run-* residue)');

echo "\n$passed passed, $failed failed\n";
exit($failed > 0 ? 1 : 0);
