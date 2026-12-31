(function () {
    'use strict';

    // 首屏占位（与 examples/hello.tp 等价，正常情况由 /api/example/hello 载入覆盖）
    var DEFAULT_CODE = [
        '// @title: 最小 Hello',
        '// @desc: 第一个 TinyPHP 程序：println 输出一行',
        '// @kind: run',
        '',
        'function main(): void',
        '{',
        '    println("hello tinyphp");',
        '}',
        ''
    ].join('\n');

    var STORAGE_KEY = 'tphp-pg-code-v1';
    var CC_KEY = 'tphp-pg-cc-v1';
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
    var readOnlyExample = false;
    var currentTab = 'run';
    var currentSlug = '';
    var loadedTitle = '';
    var loadedDesc = '';
    var suppressSave = false;
    var cLoading = false;
    var cLoadedSig = '';

    function $(id) { return document.getElementById(id); }

    function currentCc() {
        var v = $('cc-select').value;
        return (v === 'tcc' || v === 'gcc' || v === 'clang') ? v : 'tcc';
    }

    function currentFlags() {
        return ['--cc', currentCc()];
    }

    function currentSig() {
        return window.TPEditor.getValue() + '\n--cc ' + currentCc();
    }

    function setResultState(text, ok) {
        var el = $('st-result');
        el.textContent = text;
        el.className = ok === true ? 'pg-status-ok' : (ok === false ? 'pg-status-err' : '');
    }

    function setBtnRunningState() {
        var btn = $('run-btn');
        btn.disabled = running || readOnlyExample;
        btn.textContent = running ? '运行中…' : '▶ 运行';
    }

    function cCodeEl() {
        var pre = $('pane-c-pre');
        var code = pre.querySelector('code');
        if (!code) {
            pre.innerHTML = '';
            code = document.createElement('code');
            code.className = 'language-c';
            pre.appendChild(code);
        }
        return code;
    }

    function resetCPane() {
        cLoadedSig = '';
        $('c-meta-text').textContent = '点开此 Tab 时按需编译生成 C（运行过的代码直接命中缓存）';
        cCodeEl().textContent = '';
    }

    function switchTab(name) {
        currentTab = name;
        var btns = document.querySelectorAll('.pg-tab-btn');
        for (var i = 0; i < btns.length; i++) {
            btns[i].classList.toggle('active', btns[i].getAttribute('data-tab') === name);
        }
        $('pane-run').classList.toggle('show', name === 'run');
        $('pane-diag').classList.toggle('show', name === 'diag');
        $('pane-c').classList.toggle('show', name === 'c');
        if (name === 'c') loadCSource();
    }

    var tabBtns = document.querySelectorAll('.pg-tab-btn');
    for (var i = 0; i < tabBtns.length; i++) {
        tabBtns[i].addEventListener('click', function () {
            switchTab(this.getAttribute('data-tab'));
        });
    }

    function applyExampleState(kind, title, desc) {
        readOnlyExample = kind === 'display';
        window.TPEditor.setReadOnly(readOnlyExample);
        $('display-banner').style.display = readOnlyExample ? 'flex' : 'none';
        $('editor-title').textContent = title ? ('main.tp · ' + title) : 'main.tp';
        $('editor-card').title = desc || '';
        $('editor-state').textContent = readOnlyExample ? '只读展示' : '可编辑';
        $('run-btn').title = readOnlyExample ? '展示示例为只读态，请先点击「转为可编辑副本」' : '运行代码 (Ctrl+Enter)';
        setBtnRunningState();
    }

    function saveDraft(text) {
        try { localStorage.setItem(STORAGE_KEY, text); } catch (e) { }
    }

    function loadExample(slug) {
        fetch('/api/example/' + encodeURIComponent(slug)).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        }).then(function (d) {
            currentSlug = slug;
            loadedTitle = d.title || '';
            loadedDesc = d.desc || '';
            $('example-select').value = slug;
            suppressSave = true;
            window.TPEditor.setValue(d.code || '');
            suppressSave = false;
            applyExampleState(d.kind, loadedTitle, loadedDesc);

            if (d.kind !== 'display') saveDraft(d.code || '');

            $('pane-run').textContent = '（尚未运行——点「▶ 运行」或按 Ctrl+Enter）';
            $('pane-run').classList.add('pg-pane-empty');
            $('pane-diag').textContent = '（无编译诊断信息）';
            $('pane-diag').classList.add('pg-pane-empty');
            $('tab-extra').textContent = '';
            $('st-timing').textContent = '';
            $('st-error').textContent = readOnlyExample ? '仅展示示例：可切换「生成的 C」查看编译产物' : '';
            resetCPane();
            switchTab('run');
            setResultState('已载入示例：' + loadedTitle, null);
        }).catch(function (err) {
            setResultState('示例加载失败：' + String(err), false);
        });
    }

    function loadExamplesList() {
        return fetch('/api/examples').then(function (r) { return r.json(); }).then(function (list) {
            var sel = $('example-select');
            if (!Array.isArray(list)) return;
            for (var i = 0; i < list.length; i++) {
                var opt = document.createElement('option');
                opt.value = list[i].slug;
                opt.textContent = list[i].title;
                sel.appendChild(opt);
            }
        }).catch(function () { });
    }

    function loadCSource(force) {
        if (cLoading) return;
        var reqSig = currentSig();
        if (!force && cLoadedSig === reqSig) return;
        cLoading = true;
        $('c-meta-text').textContent = '正在按需编译生成 C 源码…';
        var codeEl = cCodeEl();
        codeEl.textContent = '正在生成 C 源码，请稍候…';

        fetch('/api/cgen', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: window.TPEditor.getValue(), flags: currentFlags() })
        }).then(function (resp) {
            var retry = resp.headers.get('Retry-After');
            return resp.json().then(function (data) { return { status: resp.status, retry: retry, data: data }; });
        }).then(function (res) {
            var d = res.data || {};
            var codeOut = cCodeEl();
            if (res.status === 429 || d.error === 'rate_limited') {
                cLoadedSig = '';
                $('c-meta-text').textContent = '当前编译并发已满（429），请稍后重试';
                codeOut.textContent = '稍后重试' + (res.retry ? '（Retry-After: ' + res.retry + 's）' : '');
                return;
            }
            var c = d.cSource || '';
            if (c !== '') {
                if (window.Prism && window.Prism.languages && window.Prism.languages.c) {
                    codeOut.innerHTML = window.Prism.highlight(c, window.Prism.languages.c, 'c');
                    codeOut.className = 'language-c';
                } else {
                    codeOut.textContent = c;
                }
            } else {
                codeOut.textContent = d.compileOk ? '（未读取到 C 源码）' : '编译失败，未生成 C 源码。\n\n编译诊断：\n' + (d.stderr || '');
            }

            cLoadedSig = reqSig;
            var kb = (c.length / 1024).toFixed(1);
            var meta = d.compileOk
                ? ('编译成功 · C 源码约 ' + kb + ' KB')
                : ('编译未通过' + (c !== '' ? '（以下为已生成的 C，供对照）' : '（未产出 C，详见「编译诊断」）'));
            if (d.cTruncated) meta += ' · C 已截断，仅供阅读';
            if (cLoadedSig !== currentSig()) meta += ' · 注意：代码已修改，可点「刷新 C」更新';
            $('c-meta-text').textContent = meta;

            if (!d.compileOk && d.stderr) {
                $('pane-diag').textContent = d.stderr;
                $('pane-diag').classList.remove('pg-pane-empty');
            }
        }).catch(function (err) {
            cLoadedSig = '';
            $('c-meta-text').textContent = 'C 源码请求失败';
            cCodeEl().textContent = '请求失败：' + String(err);
        }).then(function () {
            cLoading = false;
        });
    }

    // ---------------- M3：URL hash 压缩分享 ----------------
    var SHARE_HASH_PREFIX = '#s=';
    var MAX_SHARE_DECOMPRESS_BYTES = 65536; // 解压上限保护，防压缩炸弹
    var toastTimer = null;

    function showToast(text, kind, ms) {
        var el = $('pg-toast');
        if (!el) return;
        el.textContent = text;
        el.className = 'pg-toast ' + (kind || 'ok');
        el.style.display = 'block';
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { el.style.display = 'none'; }, ms || 4500);
    }

    function bytesToBase64Url(bytes) {
        var bin = '';
        for (var i = 0; i < bytes.length; i += 8192) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        }
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function base64UrlToBytes(s) {
        var b64 = s.replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4 !== 0) b64 += '=';
        var bin = atob(b64);
        var out = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    function encodeShareHash(code) {
        if (typeof CompressionStream === 'undefined') {
            return Promise.resolve('#u=' + bytesToBase64Url(new TextEncoder().encode(code)));
        }
        var cs = new CompressionStream('deflate-raw');
        var writer = cs.writable.getWriter();
        writer.write(new TextEncoder().encode(code));
        writer.close();
        return new Response(cs.readable).arrayBuffer().then(function (buf) {
            return SHARE_HASH_PREFIX + bytesToBase64Url(new Uint8Array(buf));
        });
    }

    function decodeShareHash(rawHash) {
        var h = rawHash || '';
        if (h.charAt(0) === '#') h = h.slice(1);
        var isDeflate = h.indexOf('s=') === 0;
        var isRaw = h.indexOf('u=') === 0;
        if (!isDeflate && !isRaw) return Promise.resolve(null);
        var payload = h.slice(2);
        try {
            var bytes = base64UrlToBytes(payload);
            if (!isDeflate) {
                var txt0 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                if (txt0.length > 65536) throw new Error('too large');
                return Promise.resolve({ code: txt0 });
            }
            var ds = new DecompressionStream('deflate-raw');
            var stream = new Blob([bytes]).stream().pipeThrough(ds);
            var reader = stream.getReader();
            var chunks = [];
            var total = 0;
            function pump() {
                return reader.read().then(function (r) {
                    if (r.done) {
                        var all = new Uint8Array(total);
                        var off = 0;
                        for (var i = 0; i < chunks.length; i++) {
                            all.set(chunks[i], off);
                            off += chunks[i].length;
                        }
                        return { code: new TextDecoder('utf-8', { fatal: true }).decode(all) };
                    }
                    total += r.value.length;
                    if (total > MAX_SHARE_DECOMPRESS_BYTES) {
                        reader.cancel();
                        throw new Error('decompressed size limit exceeded');
                    }
                    chunks.push(r.value);
                    return pump();
                });
            }
            return pump().catch(function () { return null; });
        } catch (e) {
            return Promise.resolve(null);
        }
    }

    function applySharedCode(code, statusLabel) {
        if (window.TPEditor.getValue() !== code) {
            suppressSave = true;
            window.TPEditor.setValue(code);
            suppressSave = false;
        }
        currentSlug = '';
        $('example-select').value = '';
        applyExampleState('run', '', '');
        $('editor-state').textContent = statusLabel || '分享代码';
        $('pane-run').textContent = '（分享代码已载入，点「▶ 运行」执行）';
        $('pane-run').classList.add('pg-pane-empty');
        $('pane-diag').textContent = '（无编译诊断信息）';
        $('pane-diag').classList.add('pg-pane-empty');
        $('tab-extra').textContent = '';
        $('st-timing').textContent = '';
        $('st-error').textContent = '';
        resetCPane();
        switchTab('run');
    }

    function copyTextToClipboard(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            return navigator.clipboard.writeText(text).then(function () { return true; }, function () {
                return fallbackCopy(text);
            });
        }
        return Promise.resolve(fallbackCopy(text));
    }

    function fallbackCopy(text) {
        try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            var ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return !!ok;
        } catch (e) {
            return false;
        }
    }

    var sharing = false;
    function shareCode() {
        if (sharing) return Promise.resolve(null);
        sharing = true;
        var code = window.TPEditor.getValue();
        var baseUrl = location.origin + location.pathname;
        return encodeShareHash(code).then(function (hash) {
            var url = baseUrl + hash;
            try { history.replaceState(null, '', url); } catch (e) { }
            return copyTextToClipboard(url).then(function (copied) {
                var tooLong = url.length > 2000;
                if (tooLong) {
                    setResultState('分享链接偏长（' + url.length + ' 字符）', false);
                    $('st-error').textContent = 'URL 超过 2000 字符，部分浏览器/网关可能截断';
                    showToast('注意：分享链接共 ' + url.length + ' 字符（超过 2000），部分浏览器或网关可能截断；服务端短链将在 M4 提供。' +
                        (copied ? '链接已复制，请提醒对方完整打开。' : '请从地址栏手动复制链接。'), 'warn', 10000);
                } else if (copied) {
                    setResultState('分享链接已生成并复制', true);
                    $('st-error').textContent = '';
                    showToast('分享链接已复制到剪贴板（' + url.length + ' 字符），可直接发送给他人', 'ok', 4500);
                } else {
                    setResultState('分享链接已更新到地址栏', true);
                    $('st-error').textContent = '';
                    showToast('当前环境无法自动写入剪贴板，链接已生成在地址栏中，请手动复制地址栏 URL', 'warn', 8000);
                }
                return { url: url, copied: copied, length: url.length, tooLong: tooLong };
            });
        }).then(function (res) {
            sharing = false;
            return res;
        }, function (err) {
            sharing = false;
            showToast('生成分享链接失败：' + String(err), 'err', 6000);
            return null;
        });
    }
    window.tphpShareLink = shareCode;

    async function initEditor() {
        var initial = DEFAULT_CODE;
        var hadSaved = false;
        var shareLoaded = false;
        var hashFailed = false;

        if (location.hash && (location.hash.indexOf('#s=') === 0 || location.hash.indexOf('#u=') === 0)) {
            var sh = await decodeShareHash(location.hash);
            if (sh && typeof sh.code === 'string') {
                initial = sh.code;
                shareLoaded = true;
            } else {
                hashFailed = true;
            }
        }

        if (!shareLoaded) {
            try {
                var saved = localStorage.getItem(STORAGE_KEY);
                if (saved && saved.trim()) { initial = saved; hadSaved = true; }
            } catch (e) { }
        }

        var saveTimer = null;
        window.TPEditor.init($('editor'), initial, function (val) {
            if (suppressSave || readOnlyExample) return;
            if (saveTimer) clearTimeout(saveTimer);
            saveTimer = setTimeout(function () { saveDraft(val); }, 300);
        }, function () { runCode(); });

        try {
            var ccSaved = localStorage.getItem(CC_KEY);
            if (ccSaved === 'tcc' || ccSaved === 'gcc' || ccSaved === 'clang') $('cc-select').value = ccSaved;
        } catch (e) { }

        loadExamplesList().then(function () {
            if (shareLoaded) {
                // 分享链接载入不覆盖 localStorage 原有草稿（除非用户随后手动编辑）
                applySharedCode(initial, '分享代码');
                setResultState('已从分享链接还原代码（可编辑）', true);
            } else if (hadSaved) {
                currentSlug = '';
                $('example-select').value = '';
                $('editor-state').textContent = '本地草稿';
            } else {
                loadExample('hello');
            }
            if (hashFailed) {
                showToast('分享链接无效或已损坏，已为你载入本地草稿/默认代码', 'err', 6500);
            }
        });

        window.addEventListener('hashchange', function () {
            if (!location.hash || (location.hash.indexOf('#s=') !== 0 && location.hash.indexOf('#u=') !== 0)) return;
            decodeShareHash(location.hash).then(function (res) {
                if (res && typeof res.code === 'string') {
                    applySharedCode(res.code, '分享代码');
                    setResultState('已从链接还原分享代码', true);
                    showToast('已从链接还原分享代码（可编辑）', 'ok', 3500);
                } else {
                    showToast('分享链接无效或已损坏', 'err', 5000);
                }
            });
        });
    }

    function runCode() {
        if (running) return;
        if (readOnlyExample) {
            setResultState('只读展示示例需先点「转为可编辑副本」', null);
            return;
        }
        running = true;
        setBtnRunningState();
        setResultState('编译运行中…', null);
        $('st-timing').textContent = '';
        $('st-error').textContent = '';
        $('tab-extra').textContent = '';

        var code = window.TPEditor.getValue();
        var cc = currentCc();
        fetch('/api/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: code, flags: currentFlags() })
        }).then(function (resp) {
            var retry = resp.headers.get('Retry-After');
            return resp.json().then(function (data) { return { status: resp.status, retry: retry, data: data }; });
        }).then(function (res) {
            var d = res.data || {};
            var outText = (d.stdout || '');
            if (d.runStderr) {
                outText += (outText && !outText.endsWith('\n') ? '\n' : '') + d.runStderr;
                $('tab-extra').textContent = '已附运行期 stderr，与 stdout 顺序可能不一致';
            }
            $('pane-run').textContent = outText !== '' ? outText : '（程序没有输出）';
            $('pane-run').classList.toggle('pg-pane-empty', outText === '');

            var diag = d.stderr || '';
            $('pane-diag').textContent = diag !== '' ? diag : '（无编译诊断信息）';
            $('pane-diag').classList.toggle('pg-pane-empty', diag === '');

            $('st-timing').textContent = '编译 ' + (d.compileMs || 0) + 'ms · 执行 ' + (d.runMs || 0) + 'ms · exit ' + (d.exitCode === null ? '—' : d.exitCode) + ' · ' + cc;
            if (d.error) {
                var label = errLabels[d.error] || d.error;
                if (d.error === 'rate_limited' && res.retry) label += '（Retry-After: ' + res.retry + 's）';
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
            $('pane-run').classList.remove('pg-pane-empty');
            setResultState('网络或服务异常', false);
            switchTab('run');
        }).then(function () {
            running = false;
            setBtnRunningState();
        });
    }

    $('share-btn').addEventListener('click', function () { shareCode(); });
    $('run-btn').addEventListener('click', runCode);
    $('reset-btn').addEventListener('click', function () {
        loadExample(currentSlug || 'hello');
    });
    $('example-select').addEventListener('change', function () {
        var slug = this.value;
        if (slug) loadExample(slug);
    });
    $('to-copy-btn').addEventListener('click', function () {
        readOnlyExample = false;
        applyExampleState('run', loadedTitle, loadedDesc);
        $('editor-state').textContent = '可编辑副本';
        saveDraft(window.TPEditor.getValue());
        setResultState('已转为可编辑副本，可自行修改或限时运行', null);
    });
    $('cc-select').addEventListener('change', function () {
        try { localStorage.setItem(CC_KEY, currentCc()); } catch (e) { }
        if (currentTab === 'c') loadCSource(true);
        $('st-timing').textContent = '当前 C 编译器：' + currentCc();
    });
    $('c-refresh-btn').addEventListener('click', function () {
        loadCSource(true);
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
        $('st-backend').textContent = 'playground v' + (d.playground || '') + ' · tphp ' + (d.tphp || '');
    }).catch(function () { });

    initEditor();
})();
