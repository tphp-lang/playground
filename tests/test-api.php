<?php
declare(strict_types=1);

/**
 * playground M1 后端黑盒测试（PHP 驱动脚本，非面向用户的运行方式）。
 * 自动编译后端到临时目录、启动实例、对 /api/* 做契约断言、最后清理进程与沙箱。
 */

$root = str_replace('\\', '/', dirname(__DIR__));
$tinyRoot = str_replace('\\', '/', getenv('TINYPHP_ROOT') ?: (dirname($root) . '/TinyPHP'));
if (!is_file($tinyRoot . '/main.php')) {
    fwrite(STDERR, "TinyPHP compiler entry not found: $tinyRoot/main.php (set TINYPHP_ROOT)\n");
    exit(2);
}

$tmp = sys_get_temp_dir() . '/pg-test-build-' . getmypid();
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

echo "[1/4] build backend ...\n";
$cmd = [PHP_BINARY, $tinyRoot . '/main.php', 'build', 'main.tp', 'runner.tp', 'config.tp', '-o', $exe];
[$rc, $out] = runCmd($cmd, $root);
if ($rc !== 0 || !is_file($exe)) {
    fwrite(STDERR, "backend build failed:\n$out\n");
    exit(1);
}

$port = 18200 + random_int(0, 400);
$base = "127.0.0.1:$port";
$env = array_merge($_SERVER ?: [], $_ENV ?: []);
foreach ($env as $k => $v) {
    if (!is_string($v)) unset($env[$k]);
}
$env['PLAYGROUND_PORT'] = (string)$port;
$env['PLAYGROUND_ROOT'] = $root;
$env['PLAYGROUND_TPHP_BIN'] = PHP_BINARY;
$env['PLAYGROUND_TPHP_MAIN'] = $tinyRoot . '/main.php';
$env['PLAYGROUND_RUN_TIMEOUT_MS'] = '2000';
$env['PLAYGROUND_COMPILE_TIMEOUT_MS'] = '20000';
$env['PLAYGROUND_OUTPUT_LIMIT_BYTES'] = '4096';
$env['PLAYGROUND_MAX_CONCURRENT'] = '1';

$serverLog = $tmp . '/server.log';
$lf = fopen($serverLog, 'w');
$proc = proc_open([$exe], [0 => ['file', $isWin ? 'NUL' : '/dev/null', 'r'], 1 => $lf, 2 => $lf], $pipes, $root, $env);

$stopServer = function () use (&$proc, $lf, $isWin, $tmp, $exeName) {
    if (is_resource($proc)) {
        $st = proc_get_status($proc);
        if ($st['running']) {
            $pid = $st['pid'];
            if ($isWin) {
                runCmd(['taskkill', '/PID', (string)$pid, '/T', '/F']);
            } else {
                proc_terminate($proc, 9);
            }
        }
        proc_close($proc);
    }
    if (is_resource($lf)) fclose($lf);
    if (PHP_OS_FAMILY !== 'Windows') {
        @unlink("$tmp/$exeName");
    }
};
register_shutdown_function($stopServer);

function rawSocket(string $base, string $reqText, bool $async = false) {
    $flags = $async ? STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT : STREAM_CLIENT_CONNECT;
    $fp = @stream_socket_client("tcp://$base", $errno, $errstr, 5, $flags);
    if (!$fp) return false;
    stream_set_timeout($fp, 30);
    if (!$async) {
        fwrite($fp, $reqText);
    }
    return $fp;
}

function parseHttpResponse(string $raw): array {
    $pos = strpos($raw, "\r\n\r\n");
    if ($pos === false) return [0, '', $raw];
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
    $fp = rawSocket($base, $req);
    if (!$fp) return [0, '', []];
    $raw = stream_get_contents($fp);
    fclose($fp);
    return parseHttpResponse((string)$raw);
}

function apiRun(string $base, array $payload): array {
    [$st, $body, $h] = httpReq($base, 'POST', '/api/run', json_encode($payload, JSON_UNESCAPED_SLASHES));
    $j = json_decode($body, true);
    return [$st, is_array($j) ? $j : [], $h, $body];
}

$ready = false;
for ($i = 0; $i < 60; $i++) {
    [$st] = httpReq($base, 'GET', '/healthz');
    if ($st === 200) { $ready = true; break; }
    usleep(200000);
}
if (!$ready) {
    fwrite(STDERR, "server did not become ready\n" . file_get_contents($serverLog) . "\n");
    exit(1);
}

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

echo "[2/4] basic & static routes ...\n";
[$st, $body] = httpReq($base, 'GET', '/healthz');
$hj = json_decode($body, true);
check($st === 200 && ($hj['ok'] ?? false) === true, 'GET /healthz returns ok');

[$st, $body] = httpReq($base, 'GET', '/api/version');
$vj = json_decode($body, true);
check($st === 200 && !empty($vj['tphp']) && !empty($vj['playground']), 'GET /api/version has versions');

[$st, $body] = httpReq($base, 'GET', '/');
check($st === 200 && strpos($body, 'TinyPHP Playground') !== false, 'GET / returns playground html');

[$st, $body] = httpReq($base, 'GET', '/js/playground.js');
check($st === 200 && strlen($body) > 1000, 'static /js/playground.js served from assets root');
[$st] = httpReq($base, 'GET', '/editor/editor.bundle.js');
check($st === 200, 'static /editor/editor.bundle.js served');

[$st, $body] = httpReq($base, 'GET', '/api/run');
check($st === 405, 'GET /api/run rejected with 405');

echo "[3/4] run contract ...\n";
[$st, $j] = apiRun($base, ['code' => "function main(): void {\n    \$a: int = 20;\n    println(\"hi \" + strval(\$a + 22));\n}\n"]);
check($st === 200 && $j['ok'] === true && strpos($j['stdout'], 'hi 42') !== false && $j['exitCode'] === 0 && $j['error'] === null, 'normal run prints and exits 0', json_encode($j));

[$st, $j] = apiRun($base, ['code' => "function main(): void {\n    \$x: int = \"not int\";\n}\n"]);
check($j['ok'] === false && $j['error'] === 'compile_error' && ($j['stderr'] ?? '') !== '', 'compile error reported in stderr with compile_error');

[$st, $j] = apiRun($base, ['code' => "function main(): void {\n    println(\"before-timeout\");\n    for (true) {}\n}\n"]);
check($j['ok'] === false && $j['error'] === 'run_timeout' && $j['exitCode'] === null && strpos($j['stdout'], 'before-timeout') !== false, 'run_timeout: exitCode null and keeps pre-timeout stdout', json_encode($j));

$bigLoop = "function main(): void {\n    \$s = \"1234567890abcdef1234567890abcdef\";\n    for (\$i = 0; \$i < 2000; \$i++) { println(\$s); }\n}\n";
[$st, $j] = apiRun($base, ['code' => $bigLoop]);
$outLen = strlen($j['stdout'] ?? '');
check($j['truncated'] === true && $j['error'] === 'output_limit' && $outLen <= 4096, 'output_limit: truncated flag and bounded stdout', "outLen=$outLen truncated=" . json_encode($j['truncated'] ?? null));

[$st, $j] = apiRun($base, ['code' => "function main(): void {\n    panic(\"boom\");\n}\n"]);
check($j['ok'] === false && $j['error'] === 'nonzero_exit' && $j['exitCode'] === 1 && strpos($j['runStderr'] ?? '', 'boom') !== false, 'panic gives nonzero_exit with runtime stderr', json_encode($j));

foreach ([
    'extern fn C_foo(): void;' => 'extern',
    '#include <stdio.h>' => 'include',
    '#flag -lm' => 'flag',
    'function main(): void { C_system(cStr("echo hi")); }' => 'C_ identifier',
] as $snippet => $tag) {
    $src = strpos($snippet, 'function main') !== false ? $snippet : $snippet . "\nfunction main(): void { println(\"ok\"); }\n";
    [, $j] = apiRun($base, ['code' => $src]);
    check($j['error'] === 'c_interop_disabled' && $j['compileMs'] === 0, "c_interop disabled: $tag", json_encode($j['error']));
}

[, $j] = apiRun($base, ['code' => "function main(): void {\n    println(\"extern #include C_system\");\n    \$s = <<<'TXT'\n#flag -lm extern C_\nTXT;\n    println(\$s);\n}\n"]);
check($j['ok'] === true && strpos($j['stdout'], '#flag -lm extern C_') !== false, 'strings/comments/heredoc with extern/#flag not false-positive', json_encode($j));

[, $j] = apiRun($base, ['code' => 'println(1);', 'flags' => ['--cflag', '-O0']]);
check($j['error'] === 'bad_request', 'non-whitelist flags rejected');
[, $j] = apiRun($base, ['code' => 'println(1);', 'flags' => ['--cc', 'badcc']]);
check($j['error'] === 'bad_request', 'invalid --cc value rejected');
[, $j] = apiRun($base, ['code' => str_repeat('a', 17000)]);
check($j['error'] === 'bad_request', 'code > 16KB rejected');
[$st, $body] = httpReq($base, 'POST', '/api/run', '{bad json');
$j = json_decode($body, true);
check($j['error'] === 'bad_request', 'malformed JSON returns bad_request');

echo "[4/4] concurrency gate & cleanup ...\n";
$longCode = "function main(): void {\n    \$s: int = 0;\n    for (\$i = 0; \$i < 400000; \$i++) { \$s = \$s + (\$i % 7); }\n    println(\$s);\n}\n";
$reqText = "POST /api/run HTTP/1.1\r\nHost: $base\r\nContent-Type: application/json\r\nContent-Length: " . strlen(json_encode(['code' => $longCode])) . "\r\nConnection: close\r\n\r\n" . json_encode(['code' => $longCode]);
$f1 = @stream_socket_client("tcp://$base", $e1, $s1, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
$f2 = @stream_socket_client("tcp://$base", $e2, $s2, 5, STREAM_CLIENT_CONNECT | STREAM_CLIENT_ASYNC_CONNECT);
check($f1 !== false && $f2 !== false, 'two concurrent sockets connected');
usleep(100000);
if ($f1) fwrite($f1, $reqText);
if ($f2) fwrite($f2, $reqText);
$codes = [];
foreach ([$f1, $f2] as $fp) {
    if ($fp) {
        stream_set_timeout($fp, 30);
        $raw = stream_get_contents($fp);
        [$c] = parseHttpResponse((string)$raw);
        $codes[] = $c;
        fclose($fp);
    }
}
sort($codes);
check($codes === [200, 429], 'concurrent limit (max=1) yields one 200 and one 429', json_encode($codes));

$deadline = time() + 20;
while (time() < $deadline) {
    [, $body] = httpReq($base, 'GET', '/healthz');
    $hj = json_decode($body, true);
    if (($hj['active'] ?? -1) === 0) break;
    usleep(200000);
}
check(($hj['active'] ?? -1) === 0, 'active count back to 0 after runs');

$left = [];
$sbDir = $root . '/sandbox';
if (is_dir($sbDir)) {
    foreach (scandir($sbDir) ?: [] as $n) {
        if ($n !== '.' && $n !== '..' && str_starts_with($n, 'run-')) $left[] = $n;
    }
}
check(count($left) === 0, 'sandbox directories cleaned up (no run-* residue)', json_encode($left));

echo "\n$passed passed, $failed failed\n";
exit($failed > 0 ? 1 : 0);
