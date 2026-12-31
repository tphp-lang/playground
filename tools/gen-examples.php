<?php
declare(strict_types=1);

/**
 * 扫描 examples/*.tp 顶部元数据注释（@title / @desc / @kind），生成 examples/index.json。
 * 后端启动时只读取 index.json 建立 slug → 文件的固定映射，不在运行时扫目录。
 */

$dir = dirname(__DIR__) . '/examples';
$preferredOrder = ['hello', 'types', 'struct-class', 'error-panic', 'json', 'threads', 'http-server'];

$items = [];
foreach (glob($dir . '/*.tp') ?: [] as $file) {
    $slug = basename($file, '.tp');
    if (!preg_match('/^[a-z0-9][a-z0-9-]*$/', $slug)) {
        fwrite(STDERR, "invalid example slug: {$slug}\n");
        exit(1);
    }
    $src = file_get_contents($file);
    $meta = ['title' => '', 'desc' => '', 'kind' => 'run'];
    foreach (explode("\n", (string)$src) as $line) {
        if (preg_match('/^\s*\/\/\s*@([a-z]+)\s*:\s*(.*?)\s*$/', $line, $m)) {
            if (array_key_exists($m[1], $meta)) {
                $meta[$m[1]] = $m[2];
            }
        }
    }
    if ($meta['title'] === '' || !in_array($meta['kind'], ['run', 'display'], true)) {
        fwrite(STDERR, "example {$slug} missing valid @title or @kind (run|display)\n");
        exit(1);
    }
    $items[] = ['slug' => $slug, 'title' => $meta['title'], 'desc' => $meta['desc'], 'kind' => $meta['kind']];
}

$orderMap = array_flip($preferredOrder);
usort($items, static function (array $a, array $b) use ($orderMap): int {
    $ia = $orderMap[$a['slug']] ?? 999;
    $ib = $orderMap[$b['slug']] ?? 999;
    return $ia !== $ib ? ($ia <=> $ib) : strcmp($a['slug'], $b['slug']);
});

$out = json_encode(['examples' => $items], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT) . "\n";
if (file_put_contents($dir . '/index.json', $out) === false) {
    fwrite(STDERR, "cannot write examples/index.json\n");
    exit(1);
}
echo 'generated examples/index.json (' . count($items) . " examples)\n";
