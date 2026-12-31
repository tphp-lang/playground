(function () {
    'use strict';

    var DEFAULT_CODE = [
        '// 欢迎来到 TinyPHP Playground',
        '// 语法基准：name-first（$name: type）',
        'function add($a: int, $b: int): int {',
        '    return $a + $b;',
        '}',
        '',
        'function main(): void {',
        '    $x: int = 20;',
        '    $y: int = 22;',
        '    println("hello tinyphp: " + strval(add($x, $y)));',
        '}',
        ''
    ].join('\n');

    var STORAGE_KEY = 'tphp-pg-code-v1';
    var LEFT_KEY = 'tphp-pg-left-pct';

    var errLabels = {
        compile_error: '编译错误（详情见「编译诊断」）',
        compile_timeout: '编译超时，已终止',
        run_timeout: '运行超时，已终止（已保留超时前输出）',
        output_limit: '输出超出上限，已截断',
        rate_limited: '当前运行人数较多，请稍后重试',
        c_interop_disabled: 'playground 暂不支持 C 互操作代码（#include/#flag/extern/C_ 不可用）',
        bad_request: '代码为空、超长或含不允许的参数',
        nonzero_exit: '程序以非 0 退出码结束',
        method_not_allowed: '请求方法不允许',
        internal: '后端执行内部错误'
    };

    var running = false;
    var currentTab = 'run';

    function $(id) { return document.getElementById(id); }

    function switchTab(name) {
        currentTab = name;
        var btns = document.querySelectorAll('.pg-tab-btn');
        for (var i = 0; i < btns.length; i++) {
            btns[i].classList.toggle('active', btns[i].getAttribute('data-tab') === name);
        }
        $('pane-run').classList.toggle('show', name === 'run');
        $('pane-diag').classList.toggle('show', name === 'diag');
        $('pane-c').classList.toggle('show', name === 'c');
    }

    var btns = document.querySelectorAll('.pg-tab-btn');
    for (var i = 0; i < btns.length; i++) {
        btns[i].addEventListener('click', function () {
            switchTab(this.getAttribute('data-tab'));
        });
    }

    function initEditor() {
        var initial = DEFAULT_CODE;
        try {
            var saved = localStorage.getItem(STORAGE_KEY);
            if (saved && saved.trim()) initial = saved;
        } catch (e) { }
        var saveTimer = null;
        window.TPEditor.init($('editor'), initial, function (val) {
            if (saveTimer) clearTimeout(saveTimer);
            saveTimer = setTimeout(function () {
                try { localStorage.setItem(STORAGE_KEY, val); } catch (e) { }
            }, 300);
        }, function () { runCode(); });
    }

    function setResultState(text, ok) {
        var el = $('st-result');
        el.textContent = text;
        el.className = ok === true ? 'pg-status-ok' : (ok === false ? 'pg-status-err' : '');
    }

    function runCode() {
        if (running) return;
        running = true;
        var btn = $('run-btn');
        btn.disabled = true;
        btn.textContent = '运行中…';
        setResultState('编译运行中…', null);
        $('st-timing').textContent = '';
        $('st-error').textContent = '';
        $('tab-extra').textContent = '';

        var code = window.TPEditor.getValue();
        fetch('/api/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: code })
        }).then(function (resp) {
            var retry = resp.headers.get('Retry-After');
            return resp.json().then(function (data) { return { status: resp.status, retry: retry, data: data }; });
        }).then(function (res) {
            var d = res.data || {};
            var outText = (d.stdout || '');
            if (d.runStderr) outText += (outText && !outText.endsWith('\n') ? '\n' : '') + d.runStderr;
            $('pane-run').textContent = outText !== '' ? outText : '（程序没有输出）';
            $('pane-run').classList.toggle('pg-pane-empty', outText === '');

            var diag = d.stderr || '';
            $('pane-diag').textContent = diag !== '' ? diag : '（无编译诊断信息）';
            $('pane-diag').classList.toggle('pg-pane-empty', diag === '');

            $('st-timing').textContent = '编译 ' + (d.compileMs || 0) + 'ms · 执行 ' + (d.runMs || 0) + 'ms · exit ' + (d.exitCode === null ? '—' : d.exitCode);
            if (d.error) {
                var label = errLabels[d.error] || d.error;
                $('st-error').textContent = label;
                setResultState(d.truncated && d.ok ? '运行完成（输出已截断）' : '运行未成功', d.truncated && d.ok);
            } else {
                setResultState(d.ok ? '运行成功' : '未成功', !!d.ok);
            }

            if (res.status === 429) {
                switchTab('diag');
            } else if (d.error === 'compile_error' || d.error === 'compile_timeout') {
                switchTab('diag');
            } else {
                switchTab('run');
            }
        }).catch(function (err) {
            $('pane-run').textContent = '请求失败：' + String(err);
            setResultState('网络或服务异常', false);
            switchTab('run');
        }).then(function () {
            running = false;
            btn.disabled = false;
            btn.textContent = '▶ 运行';
        });
    }

    window.tphpShareLink = function () {
        setResultState('分享链接将在 M3 开放（M1 已支持 localStorage 自动暂存）', null);
    };

    $('run-btn').addEventListener('click', runCode);
    $('reset-btn').addEventListener('click', function () {
        window.TPEditor.setValue(DEFAULT_CODE);
        try { localStorage.removeItem(STORAGE_KEY); } catch (e) { }
        setResultState('已重置为示例代码', null);
    });
    document.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            runCode();
        }
        if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
            e.preventDefault();
            window.tphpShareLink();
        }
    });

    // 分栏拖拽（持久化比例）
    (function initSplitter() {
        var main = $('pg-main');
        var split = $('splitter');
        var dragging = false;
        function applyPct(pct) {
            if (pct < 20) pct = 20;
            if (pct > 80) pct = 80;
            main.style.setProperty('--pg-left', pct.toFixed(1) + 'fr');
            main.style.setProperty('--pg-right', (100 - pct).toFixed(1) + 'fr');
            main.style.gridTemplateColumns = (pct.toFixed(1)) + '% 6px 1fr';
        }
        try {
            var saved = parseFloat(localStorage.getItem(LEFT_KEY));
            if (saved >= 20 && saved <= 80) {
                var rightFr = ((100 - saved) / saved).toFixed(3);
                main.style.gridTemplateColumns = saved + '% 6px ' + rightFr + 'fr';
            }
        } catch (e) { }
        split.addEventListener('mousedown', function (e) {
            dragging = true;
            e.preventDefault();
        });
        document.addEventListener('mousemove', function (e) {
            if (!dragging) return;
            var rect = main.getBoundingClientRect();
            var pct = ((e.clientX - rect.left) / rect.width) * 100;
            applyPct(pct);
        });
        document.addEventListener('mouseup', function (e) {
            if (!dragging) return;
            dragging = false;
            try {
                var rect = main.getBoundingClientRect();
                localStorage.setItem(LEFT_KEY, (((e.clientX - rect.left) / rect.width) * 100).toFixed(1));
            } catch (err) { }
        });
    })();

    fetch('/api/version').then(function (r) { return r.json(); }).then(function (d) {
        $('ver-label').textContent = 'v' + (d.playground || '') + ' · tphp ' + (d.tphp || '');
        $('st-backend').textContent = 'TinyPHP ' + (d.tphp || '');
    }).catch(function () { });

    initEditor();
})();
