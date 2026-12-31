/**
 * test-native-chrome-e2e.js — 原生 Google Chrome 端到端验证脚本
 *
 * 运行方式（真实 GUI，需要非沙箱桌面权限）：
 *   node tests/integration/test-native-chrome-e2e.js
 *
 * 安全约束：
 *   - 使用独立临时 dataDir，绝不触碰用户真实 Chrome 配置；
 *   - 所有进程清理只按精确 --user-data-dir 匹配测试目录，绝不按进程名批量结束 Chrome。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..', '..');
const { ChromeLauncher, findChrome } = require(path.join(ROOT, 'src/controller/chrome-launcher.js'));
const { CdpClient } = require(path.join(ROOT, 'src/controller/cdp-client.js'));
const fpGen = require(path.join(ROOT, 'src/shared/fp-gen.js'));

const ART_DIR = path.join(ROOT, '.tmp');
const REPORT_PATH = path.join(ART_DIR, 'native-chrome-e2e-report.json');
const TASKBAR_SHOT = path.join(ART_DIR, 'native-chrome-e2e-taskbar.png');
const WINDOW_SHOT = path.join(ART_DIR, 'native-chrome-e2e-window.png');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const logger = {
  info: (m, x) => console.log('[INFO]', m, x ? JSON.stringify(x).slice(0, 200) : ''),
  warn: (m, x) => console.warn('[WARN]', m, x ? JSON.stringify(x).slice(0, 200) : ''),
  error: (m, x) => console.error('[ERR]', m, x ? JSON.stringify(x).slice(0, 200) : '')
};

const results = { startedAt: new Date().toISOString(), checks: {}, details: {} };
function record(name, pass, detail) {
  results.checks[name] = !!pass;
  results.details[name] = detail;
  console.log((pass ? 'PASS' : 'FAIL') + ' - ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 260) : ''));
  if (!pass) throw new Error('断言失败: ' + name);
}

/** 构建纯 ASCII PowerShell 辅助脚本（图标校验 / 原生窗口截图 / 进程计数） */
function buildE2EHelperScript() {
  return [
    'param(',
    '  [string]$Action,',
    '  [string]$UserDataDir = "",',
    '  [string]$RootDir = "",',
    '  [string]$IconPath = "",',
    '  [string]$Mode = "window",',
    '  [string]$OutPath = ""',
    ')',
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing',
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public class E2ENative {',
    '    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int n);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int n);',
    '    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr LoadImage(IntPtr inst, string name, uint type, int cx, int cy, uint flags);',
    '    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);',
    '    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);',
    '    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);',
    '    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
    '    public static List<IntPtr> FindWins(HashSet<uint> pids) {',
    '        List<IntPtr> list = new List<IntPtr>();',
    '        EnumWindows(delegate(IntPtr hWnd, IntPtr lp) {',
    '            if (!IsWindowVisible(hWnd)) return true;',
    '            uint pid = 0; GetWindowThreadProcessId(hWnd, out pid);',
    '            if (!pids.Contains(pid)) return true;',
    '            StringBuilder sb = new StringBuilder(256); GetClassName(hWnd, sb, 256);',
    '            if (sb.ToString().StartsWith("Chrome_WidgetWin_")) list.Add(hWnd);',
    '            return true;',
    '        }, IntPtr.Zero);',
    '        return list;',
    '    }',
    '}',
    '"@',
    '',
    'function Get-PidsForDir([string]$dir) {',
    '    $set = New-Object \'System.Collections.Generic.HashSet[uint32]\'',
    '    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'")) {',
    '        $c = [string]$p.CommandLine',
    '        if ($c -and $c.IndexOf($dir, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $c.IndexOf(\'--user-data-dir=\', [StringComparison]::OrdinalIgnoreCase) -ge 0) {',
    '            [void]$set.Add([uint32]$p.ProcessId)',
    '        }',
    '    }',
    '    return $set',
    '}',
    '',
    'if ($Action -eq "CountProcs") {',
    '    $count = 0',
    '    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'")) {',
    '        if ($p.CommandLine -and $p.CommandLine.IndexOf($RootDir, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $count++ }',
    '    }',
    '    $watchers = 0',
    '    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name=\'powershell.exe\'")) {',
    '        if ($p.CommandLine -and $p.CommandLine.IndexOf($RootDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $p.CommandLine.IndexOf("chrome-icon-watcher.ps1", [StringComparison]::OrdinalIgnoreCase) -ge 0) { $watchers++ }',
    '    }',
    '    Write-Output (ConvertTo-Json @{ chromeProcs = $count; watchers = $watchers } -Compress)',
    '    exit 0',
    '}',
    '',
    '$pids = Get-PidsForDir $UserDataDir',
    '$wins = [E2ENative]::FindWins($pids)',
    '',
    'if ($Action -eq "ListWins") {',
    '    $arr = @()',
    '    foreach ($h in $wins) {',
    '        $t = New-Object System.Text.StringBuilder 256',
    '        [void][E2ENative]::GetWindowText($h, $t, 256)',
    '        $r = New-Object E2ENative+RECT',
    '        [void][E2ENative]::GetWindowRect($h, [ref]$r)',
    '        $arr += @{ hwnd = $h.ToInt64(); title = $t.ToString(); w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top) }',
    '    }',
    '    Write-Output (ConvertTo-Json @{ count = $wins.Count; windows = @($arr) } -Compress)',
    '    exit 0',
    '}',
    '',
    'if ($Action -eq "CheckIcon") {',
    '    $ok = $false',
    '    $curBig = 0; $expBig = 0; $samePixels = $false',
    '    foreach ($h in $wins) {',
    '        $curBig = [E2ENative]::SendMessage($h, 0x7F, [IntPtr]1, [IntPtr]::Zero).ToInt64()',
    '        $expBig = [E2ENative]::LoadImage([IntPtr]::Zero, $IconPath, 1, 32, 32, 0x10).ToInt64()',
    '        if ($curBig -ne 0 -and $curBig -eq $expBig) { $ok = $true }',
    '        if ($curBig -ne 0 -and $expBig -ne 0) {',
    '            try {',
    '                $b1 = [System.Drawing.Icon]::FromHandle([IntPtr]$curBig).ToBitmap()',
    '                $b2 = [System.Drawing.Icon]::FromHandle([IntPtr]$expBig).ToBitmap()',
    '                $diff = $false',
    '                for ($x = 0; $x -lt 32; $x++) { for ($y = 0; $y -lt 32; $y++) { if ($b1.GetPixel($x, $y).ToArgb() -ne $b2.GetPixel($x, $y).ToArgb()) { $diff = $true; break } } if ($diff) { break } }',
    '                if (-not $diff) { $samePixels = $true }',
    '            } catch {}',
    '        }',
    '        if ($ok -or $samePixels) { break }',
    '    }',
    '    Write-Output (ConvertTo-Json @{ winCount = $wins.Count; curBig = $curBig; expBig = $expBig; handleMatch = $ok; pixelMatch = $samePixels } -Compress)',
    '    exit 0',
    '}',
    '',
    'if ($Action -eq "Capture") {',
    '    if ($Mode -eq "taskbar") {',
    '        $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
    '        $bmp = New-Object System.Drawing.Bitmap $b.Width, 110',
    '        $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '        $okTb = $false',
    '        $thWnd = [E2ENative]::FindWindow("Shell_TrayWnd", $null)',
    '        if ($null -ne $thWnd -and $thWnd -ne [IntPtr]::Zero) {',
    '            $tr = New-Object E2ENative+RECT',
    '            [void][E2ENative]::GetWindowRect($thWnd, [ref]$tr)',
    '            $tw = [int]($tr.Right - $tr.Left); $thH = [int]($tr.Bottom - $tr.Top)',
    '            if ($tw -gt 0 -and $thH -gt 0 -and $thH -le 400) {',
    '                try {',
    '                    $fullTb = New-Object System.Drawing.Bitmap $tw, $thH',
    '                    $fg = [System.Drawing.Graphics]::FromImage($fullTb)',
    '                    $fhdc = $fg.GetHdc()',
    '                    $okPwTb = [E2ENative]::PrintWindow($thWnd, $fhdc, 2)',
    '                    $fg.ReleaseHdc($fhdc); $fg.Dispose()',
    '                    if ($okPwTb) { $g.DrawImage($fullTb, (New-Object System.Drawing.Rectangle(0, (110 - $thH), $tw, $thH)), (New-Object System.Drawing.Rectangle(0, 0, $tw, $thH)), [System.Drawing.GraphicsUnit]::Pixel); $okTb = $true }',
    '                    $fullTb.Dispose()',
    '                } catch { $okTb = $false }',
    '            }',
    '        }',
    '        if (-not $okTb) { try { $g.CopyFromScreen($b.X, ($b.Bottom - 110), 0, 0, (New-Object System.Drawing.Size($b.Width, 110))) } catch {} }',
    '        $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)',
    '        $g.Dispose(); $bmp.Dispose()',
    '        Write-Output "OK"',
    '        exit 0',
    '    }',
    '    if ($wins.Count -gt 0) {',
    '        $h = $wins[0]',
    '        [void][E2ENative]::ShowWindow($h, 9)',
    '        [void][E2ENative]::ShowWindow($h, 5)',
    '        [void][E2ENative]::BringWindowToTop($h)',
    '        [void][E2ENative]::SetForegroundWindow($h)',
    '        Start-Sleep -Milliseconds 700',
    '        $r = New-Object E2ENative+RECT',
    '        [void][E2ENative]::GetWindowRect($h, [ref]$r)',
    '        $w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top',
    '        $bmp = New-Object System.Drawing.Bitmap $w, $hh',
    '        $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '        $hdc = $g.GetHdc()',
    '        $okPw = [E2ENative]::PrintWindow($h, $hdc, 2)',
    '        $g.ReleaseHdc($hdc)',
    '        if (-not $okPw) { $g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size($w, $hh))) }',
    '        $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)',
    '        $g.Dispose(); $bmp.Dispose()',
    '        Write-Output "OK"',
    '        exit 0',
    '    }',
    '    Write-Output "NO_WINDOW"',
    '    exit 0',
    '}',
    ''
  ].join('\r\n');
}

function runPs(helperPath, args) {
  const out = execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', helperPath, ...args
  ], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return String(out || '').trim();
}

function httpJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 5000, () => { req.destroy(new Error('http timeout')); });
  });
}

/** 启动本地 HTTP 测试服务器（面板、内联脚本检测、Cookie 检测、favicon） */
function startTestServer(appIconBuf) {
  // 1x1 红色 PNG
  const redPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const hitCounts = {};
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/inline') {
      const token = u.searchParams.get('token') || '';
      if (token) hitCounts[token] = (hitCounts[token] || 0) + 1;
    }
    if (u.pathname === '/panel') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>IP Panel E2E</title></head><body><h1>FP Panel OK</h1><div id="t">panel</div></body></html>`);
      return;
    }
    if (u.pathname === '/inline') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>InlineProbe</title></head><body><h1>inline</h1>
<script>
window.__inlineProbe = {
  hw: navigator.hardwareConcurrency,
  ua: navigator.userAgent,
  lang: navigator.language,
  platform: navigator.platform,
  sw: screen.width,
  fp: !!window.__mirageFpApplied,
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone
};
document.title = 'INLINE_HW_' + window.__inlineProbe.hw;
</script>
</body></html>`);
      return;
    }
    if (u.pathname === '/set-cookie') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><script>
document.cookie = 'envOnlyA=alphaCookie123; path=/';
localStorage.setItem('envStorageA', 'alphaStorage123');
window.__setDone = true;
</script>set</body></html>`);
      return;
    }
    if (u.pathname === '/get-cookie') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><script>
window.__cookieProbe = { cookie: document.cookie, ls: localStorage.getItem('envStorageA') };
</script>get</body></html>`);
      return;
    }
    if (u.pathname === '/favicon.ico' || u.pathname === '/red-fav.ico') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(redPng);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Environment A - Native Chrome</title><link rel="icon" href="/red-fav.ico"></head><body style="font-family:sans-serif;padding:24px"><h1>原生 Chrome 环境窗口</h1><p>地址栏与标签栏为 Google Chrome 原生界面。</p></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hitCounts })));
}

/** 启动带标记的本地 HTTP 代理（支持普通 HTTP 转发/直接响应 + CONNECT 隧道） */
function startProxyServer(tag) {
  const stats = { httpTotal: 0, probeHits: 0, connectTotal: 0, urls: [] };
  const srv = http.createServer((req, res) => {
    stats.httpTotal++;
    stats.urls.push(String(req.url).slice(0, 120));
    const target = String(req.url || '');
    if (target.includes('/proxy-probe')) {
      stats.probeHits++;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Connection': 'close' });
      res.end(JSON.stringify({ tag, proxyPort: srv.address().port, viaProxy: true }));
      return;
    }
    // 其他普通 HTTP 请求转发上游
    try {
      const u = new URL(target.startsWith('http') ? target : ('http://' + (req.headers.host || '') + target));
      const preq = http.request({ hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers: req.headers, timeout: 6000 }, (pres) => {
        res.writeHead(pres.statusCode || 502, Object.assign({ 'Access-Control-Allow-Origin': '*' }, pres.headers));
        pres.pipe(res);
      });
      preq.on('error', () => { try { res.writeHead(502); res.end(); } catch (e) {} });
      req.pipe(preq);
    } catch (e) { res.writeHead(400); res.end(); }
  });
  srv.on('connect', (req, clientSocket, head) => {
    stats.connectTotal++;
    const parts = String(req.url || '').split(':');
    const host = parts[0], port = Number(parts[1] || 443);
    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => { try { clientSocket.destroy(); } catch (e) {} });
    clientSocket.on('error', () => { try { upstream.destroy(); } catch (e) {} });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port, stats })));
}

/** 通过 browser WS 调用 Target.createTarget / closeTarget */
async function browserTargetCmd(port, method, params) {
  const info = await httpJson(`http://127.0.0.1:${port}/json/version`);
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  try {
    const id = 1;
    const p = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws cmd timeout')), 10000);
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.id === id) { clearTimeout(t); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); }
      });
    });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
    return await p;
  } finally { ws.close(); }
}

async function evalOnTargetId(port, targetId, expression) {
  const list = await httpJson(`http://127.0.0.1:${port}/json/list`);
  const t = list.find(x => x.id === targetId);
  if (!t || !t.webSocketDebuggerUrl) throw new Error('找不到目标页 ' + targetId);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('eval timeout')), 8000);
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.id === 1) { clearTimeout(timer); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result && m.result.result ? m.result.result.value : null); }
      });
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
  } finally { ws.close(); }
}

async function main() {
  fs.mkdirSync(ART_DIR, { recursive: true });
  // 隔离临时 dataDir（测试专用目录，不碰用户真实数据）
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-native-e2e-'));
  const helperPath = path.join(dataDir, 'e2e-helper.ps1');
  fs.writeFileSync(helperPath, buildE2EHelperScript(), 'ascii');
  console.log('E2E 临时 dataDir:', dataDir);

  const testSrv = await startTestServer(fs.readFileSync(path.join(ROOT, 'app-icon.ico')));
  const proxyA = await startProxyServer('ENV_A_PROXY');
  const proxyB = await startProxyServer('ENV_B_PROXY');
  const chromePath = findChrome();
  const launcher = new ChromeLauncher(logger, dataDir, { iconPath: path.join(ROOT, 'app-icon.ico') });
  if (chromePath) launcher.setChromePath(chromePath);
  const realVersion = launcher.getVersion();
  record('chrome-available-and-version', launcher.isAvailable() && /^159\./.test(realVersion), { path: launcher.chromePath, version: realVersion });

  const cdp = new CdpClient(logger);
  const seedA = crypto.randomBytes(16).toString('hex');
  const seedB = crypto.randomBytes(16).toString('hex');
  const fpA = fpGen.generateFingerprint(seedA, realVersion, { language: 'zh-CN' });
  const fpB = fpGen.generateFingerprint(seedB, realVersion, { language: 'en-US' });
  fpA.hardwareConcurrency = 4;
  fpB.hardwareConcurrency = 14; // 强制区分 A/B 硬件并发数，验证各自独立指纹

  const profileA = {
    id: 'e2eA_' + Date.now(), name: 'E2E-A', fingerprint: fpA,
    proxy: { mode: 'manual', channel: { kind: 'upstream', upstream: { scheme: 'http', host: '127.0.0.1', port: proxyA.port } } }
  };
  const profileB = {
    id: 'e2eB_' + Date.now(), name: 'E2E-B', fingerprint: fpB,
    proxy: { mode: 'manual', channel: { kind: 'upstream', upstream: { scheme: 'http', host: '127.0.0.1', port: proxyB.port } } }
  };

  let resultA = null, resultB = null;
  try {
    // ========== a. 双实例原生 Chrome ==========
    resultA = await launcher.launch(profileA, { initialBlank: true });
    resultB = await launcher.launch(profileB, { initialBlank: true });
    const infoA = await httpJson(`http://127.0.0.1:${resultA.port}/json/version`);
    const infoB = await httpJson(`http://127.0.0.1:${resultB.port}/json/version`);
    record('a-two-native-chrome-processes',
      /^Chrome\//.test(infoA.Browser) && /^Chrome\//.test(infoB.Browser) &&
      resultA.pid !== resultB.pid && resultA.port !== resultB.port &&
      launcher.get(profileA.id).userDataDir !== launcher.get(profileB.id).userDataDir,
      { browserA: infoA.Browser, browserB: infoB.Browser, pidA: resultA.pid, pidB: resultB.pid }
    );

    await cdp.connect(resultA.port, profileA);
    await cdp.connect(resultB.port, profileB);

    // ========== d. 首页为 IP 检测页（autoAttach 注入后导航）==========
    const panelUrlA = `http://127.0.0.1:${testSrv.port}/panel?env=A`;
    const panelUrlB = `http://127.0.0.1:${testSrv.port}/panel?env=B`;
    await cdp.ensurePanelPage(resultA.port, panelUrlA);
    await cdp.ensurePanelPage(resultB.port, panelUrlB);
    await sleep(1200);
    let targetsA = await cdp._getTargets(resultA.port);
    const panelPageA = targetsA.find(t => t.type === 'page' && t.url.startsWith(panelUrlA));
    const activeA = cdp._pickPage(targetsA, cdp._stateForPort(resultA.port).preferredTargetId);
    record('d-home-is-panel-url',
      !!panelPageA && activeA && activeA.url.startsWith(`http://127.0.0.1:${testSrv.port}/panel`) &&
      !targetsA.some(t => /env-browser\.html/i.test(t.url || '')),
      { panelUrl: panelPageA && panelPageA.url, pickedUrl: activeA && activeA.url }
    );

    // 原生窗口存在（Chrome_WidgetWin）且无自绘壳
    const winsInfo = JSON.parse(runPs(helperPath, ['-Action', 'ListWins', '-UserDataDir', launcher.get(profileA.id).userDataDir]));
    record('a-native-widget-windows-exist', winsInfo.count > 0 && winsInfo.windows.some(w => w.w > 400 && w.h > 300), winsInfo);

    // 原生 Chrome 设置页可打开（autoAttach 对 chrome:// 自动放行并 detach，不卡死）
    const settingsT = await browserTargetCmd(resultA.port, 'Target.createTarget', { url: 'chrome://settings/' });
    await sleep(2000);
    targetsA = await cdp._getTargets(resultA.port);
    const settingsTarget = targetsA.find(t => t.id === settingsT.targetId);
    record('a-chrome-settings-opens', !!settingsTarget && settingsTarget.url.startsWith('chrome://settings/'), { url: settingsTarget && settingsTarget.url });
    // 切回检测页并关闭 settings 标签
    await browserTargetCmd(resultA.port, 'Target.closeTarget', { targetId: settingsT.targetId });
    await cdp.ensurePanelPage(resultA.port, panelUrlA);

    // verifyFingerprint 全维度校验
    const vfA = await cdp.verifyFingerprint(resultA.port, profileA, { skipWait: true });
    const vfB = await cdp.verifyFingerprint(resultB.port, profileB, { skipWait: true });
    record('c-verify-fingerprint-all-dimensions', vfA.matched === true && vfB.matched === true, { mA: vfA.matched, mmA: vfA.mismatches, mB: vfB.matched, mmB: vfB.mismatches, expB: vfB.expected, actB: vfB.actual });

    // ========== b. 代理隔离 ==========
    const probeExpr = (u) => `(async function(){const r = await fetch(${JSON.stringify(u)}, {cache:'no-store'}); return await r.json();})()`;
    const resProxyA = await cdp._evalOnPage(resultA.port, probeExpr(`http://probe.local/proxy-probe?from=A`), { awaitPromise: true });
    const resProxyB = await cdp._evalOnPage(resultB.port, probeExpr(`http://probe.local/proxy-probe?from=B`), { awaitPromise: true });
    // 同时触发若干普通 HTTP 请求走代理，确保代理计数充足
    await cdp._evalOnPage(resultA.port, probeExpr(`http://probe.local/proxy-probe?extra=1`), { awaitPromise: true });
    record('b-proxy-isolation-and-counts',
      resProxyA && resProxyA.tag === 'ENV_A_PROXY' && resProxyB && resProxyB.tag === 'ENV_B_PROXY' &&
      proxyA.stats.probeHits >= 2 && proxyB.stats.probeHits >= 1,
      { fromA: resProxyA, fromB: resProxyB, statsA: proxyA.stats.httpTotal, statsB: proxyB.stats.httpTotal }
    );
    // 面板 URL 走 bypass 直连打开：代理日志里不得出现 127.0.0.1:<panelPort>
    const panelInProxy = proxyA.stats.urls.concat(proxyB.stats.urls).some(u => u.includes('127.0.0.1:' + testSrv.port + '/panel'));
    record('b-panel-bypass-proxy-direct', !panelInProxy && !!panelPageA, { panelInProxy });

    // ========== c. 指纹注入无闪烁（sawAtScript）与新标签注入 ==========
    const inlineUrlA = `http://127.0.0.1:${testSrv.port}/inline?env=A`;
    await cdp.navigateTo(resultA.port, inlineUrlA);
    await sleep(1000);
    const inlineA = JSON.parse(await evalOnTargetId(resultA.port, activeA.id, 'JSON.stringify(window.__inlineProbe||{})'));
    record('c-inline-script-sees-fp-immediately', inlineA.hw === 4 && inlineA.fp === true && inlineA.ua === fpA.userAgent, inlineA);

    // B 环境同样验证内联脚本首帧看到 B 的指纹（14 核而非 A 的 4 核）
    const inlineUrlB = `http://127.0.0.1:${testSrv.port}/inline?env=B`;
    await cdp.navigateTo(resultB.port, inlineUrlB);
    await sleep(1000);
    const listB = await cdp._getTargets(resultB.port);
    const pageB = listB.find(t => t.type === 'page' && t.url.includes('/inline'));
    const inlineB = JSON.parse(await evalOnTargetId(resultB.port, pageB.id, 'JSON.stringify(window.__inlineProbe||{})'));
    record('c-env-b-inline-sees-own-fp', inlineB.hw === 14 && inlineB.fp === true && inlineB.hw !== inlineA.hw, inlineB);

    // 模拟真实用户 Ctrl+T 打开新标签（chrome://newtab/）再输入网址导航：
    // autoAttach 在 chrome://newtab/ 保持 session 并预注册脚本 → Page.navigate 后首帧内联脚本即读到伪装值且无 reload
    const ntToken = 'nt_' + Date.now();
    const newTabUrl = `http://127.0.0.1:${testSrv.port}/inline?env=A-newtab&token=${ntToken}`;
    const nt = await browserTargetCmd(resultA.port, 'Target.createTarget', { url: 'chrome://newtab/' });
    await sleep(1000); // 等待 autoAttach 完成 newtab session 注入注册
    await browserTargetCmd(resultA.port, 'Target.createTarget', { url: 'about:blank' }).then(async (nt2) => {
      await sleep(600);
      await cdp._sendToPageTarget(resultA.port, nt2.targetId, 'Page.navigate', { url: `http://127.0.0.1:${testSrv.port}/inline?env=A-blanktab&token=${ntToken}_blank` });
    });
    const navOnNewTab = await evalOnTargetId(resultA.port, nt.targetId, '1').catch(() => null);
    // 通过 CDP Page.navigate 导航 newtab 标签到测试页
    const listTmp = await cdp._getTargets(resultA.port);
    const ntInfo = listTmp.find(x => x.id === nt.targetId);
    const wsp = new WebSocket(ntInfo.webSocketDebuggerUrl);
    await new Promise((r) => wsp.once('open', r));
    wsp.send(JSON.stringify({ id: 99, method: 'Page.navigate', params: { url: newTabUrl } }));
    await sleep(1500);
    wsp.close();
    const inlineNewTab = JSON.parse(await evalOnTargetId(resultA.port, nt.targetId, 'JSON.stringify(window.__inlineProbe||{})'));
    const blankTokenHits = testSrv.hitCounts[ntToken + '_blank'];
    record('c-new-user-tab-injected-before-script',
      inlineNewTab.hw === 4 && inlineNewTab.fp === true && testSrv.hitCounts[ntToken] === 1 && blankTokenHits === 1,
      { newtabInline: inlineNewTab, newtabHits: testSrv.hitCounts[ntToken], blankTabHits: blankTokenHits, sanity: navOnNewTab }
    );

    // ========== Cookie / localStorage 隔离 ==========
    await cdp.navigateTo(resultA.port, `http://127.0.0.1:${testSrv.port}/set-cookie`);
    await sleep(1200);
    await cdp.navigateTo(resultB.port, `http://127.0.0.1:${testSrv.port}/get-cookie`);
    await sleep(1200);
    const cookieA = await cdp._evalOnPage(resultA.port, 'JSON.stringify({c:document.cookie, ls:localStorage.getItem("envStorageA")})');
    // B 的 preferredTarget 被 navigateTo 设置为 pageB
    const cookieB = JSON.parse(await evalOnTargetId(resultB.port, pageB.id, 'JSON.stringify(window.__cookieProbe||{})'));
    record('c-cookie-and-storage-isolated',
      String(cookieA).includes('envOnlyA=alphaCookie123') && cookieB.cookie === '' && cookieB.ls === null,
      { cookieA, cookieB }
    );

    // ========== e. 任务栏图标为应用图标 & watcher 防 favicon 覆盖 ==========
    await cdp.navigateTo(resultA.port, `http://127.0.0.1:${testSrv.port}/?envA=main`);
    await cdp.bringToFront(resultA.port);
    await sleep(3500); // 给 watcher 至少两轮 1.5s 设置图标
    const iconCheck1 = JSON.parse(runPs(helperPath, ['-Action', 'CheckIcon', '-UserDataDir', launcher.get(profileA.id).userDataDir, '-IconPath', launcher.iconManager.iconPath]));
    record('e-taskbar-icon-applied', iconCheck1.winCount > 0 && (iconCheck1.handleMatch || iconCheck1.pixelMatch), iconCheck1);

    // 带红色 favicon 的页面停留 4 秒，验证图标不被 favicon 覆盖或 watcher 恢复
    await cdp.navigateTo(resultA.port, `http://127.0.0.1:${testSrv.port}/?faviconRefresh=${Date.now()}`);
    await sleep(4000);
    const iconCheck2 = JSON.parse(runPs(helperPath, ['-Action', 'CheckIcon', '-UserDataDir', launcher.get(profileA.id).userDataDir, '-IconPath', launcher.iconManager.iconPath]));
    record('e-icon-survives-favicon-4s', iconCheck2.winCount > 0 && (iconCheck2.handleMatch || iconCheck2.pixelMatch), iconCheck2);

    // 截图：任务栏区域 + 浏览器窗口（原生地址栏/标签栏）
    runPs(helperPath, ['-Action', 'Capture', '-Mode', 'taskbar', '-OutPath', TASKBAR_SHOT]);
    runPs(helperPath, ['-Action', 'Capture', '-Mode', 'window', '-UserDataDir', launcher.get(profileA.id).userDataDir, '-OutPath', WINDOW_SHOT]);
    record('e-screenshots-captured', fs.existsSync(TASKBAR_SHOT) && fs.statSync(TASKBAR_SHOT).size > 1000 && fs.existsSync(WINDOW_SHOT) && fs.statSync(WINDOW_SHOT).size > 1000, { TASKBAR_SHOT, WINDOW_SHOT });

    // ========== f. 关闭 A 不影响 B；closeAll 后进程与 watcher 全退出 ==========
    cdp.disconnect(profileA.id);
    launcher.close(profileA.id);
    await sleep(1500);
    const bStillAlive = await httpJson(`http://127.0.0.1:${resultB.port}/json/version`).catch(() => null);
    const bEval = bStillAlive ? await cdp._evalOnPage(resultB.port, '1+41') : null;
    record('f-close-a-leaves-b-running', !!bStillAlive && bEval === 42 && !launcher.get(profileA.id), { bBrowser: bStillAlive && bStillAlive.Browser, bEval });

    cdp.disconnect(profileB.id);
    launcher.closeAll();
    await sleep(2000);
    const leftover = JSON.parse(runPs(helperPath, ['-Action', 'CountProcs', '-RootDir', dataDir]));
    record('f-all-test-chrome-and-watcher-cleaned', leftover.chromeProcs === 0 && leftover.watchers === 0, leftover);

    results.ok = true;
  } catch (e) {
    results.ok = false;
    results.error = String(e && e.stack || e);
    console.error('E2E 失败：', e);
  } finally {
    try { cdp.disconnect(profileA.id); cdp.disconnect(profileB.id); } catch (e) {}
    try { launcher.closeAll(); } catch (e) {}
    await sleep(1500);
    try {
      const left = JSON.parse(runPs(helperPath, ['-Action', 'CountProcs', '-RootDir', dataDir]));
      results.finalLeftover = left;
      if (left.chromeProcs > 0) {
        // 只清理测试目录下残留的精确 --user-data-dir 进程
        const cleanupPs = path.join(dataDir, 'e2e-cleanup.ps1');
        fs.writeFileSync(cleanupPs, [
          'param([string]$RootDir)',
          `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${dataDir.replace(/'/g, "''")}', [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
        ].join('\n'), 'ascii');
        execFileSync('powershell.exe', ['-NoProfile', '-File', cleanupPs, '-RootDir', dataDir], { windowsHide: true, stdio: 'ignore' });
        await sleep(1000);
      }
    } catch (e) {}
    try { testSrv.server.close(); } catch (e) {}
    try { proxyA.server.close(); proxyB.server.close(); } catch (e) {}
    results.finishedAt = new Date().toISOString();
    fs.writeFileSync(REPORT_PATH, JSON.stringify(results, null, 2), 'utf8');
    console.log('E2E 报告已写入：', REPORT_PATH);
    // 清理测试数据目录（不影响已保存的 .tmp 截图与报告）
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { console.warn('临时目录清理告警：', e.message); }
    process.exit(results.ok ? 0 : 1);
  }
}

main();
