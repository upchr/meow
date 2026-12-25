# 打 TV 的 drpy 载荷（node-payload-drpy.zip）
#
# 目的：让 TV 的普通 `.js` 源也能跑在 node 载荷里（和 PC/Docker 同一套 drpy），
# 不再只有 QuickJS 一条路。nodejs-mobile 一进程只能 node_start 一次，所以它
# 和弹幕 / park / hgx 在同一个 node 进程里串起来（见 assets/meow-entry.cjs）。
#
# 内容：server.js / host.js / worker.js / sync-http* / park/hgx 引擎 / lib/ +
# node_modules（cheerio、crypto-js、sync-fetch、linkedom）。
# 与 iOS 的 prepare-drpy-payload.sh 同源；两处都保留 undici 桩（nodejs-mobile
# 的 V8 没编 WASM，cheerio 依赖的真 undici 一加载就抛）。
#
# 用法：pwsh -File client/apps/tv/build-drpy-payload.ps1 [-Clean]
param(
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'
$tvDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $tvDir))   # client/apps/tv -> repo 根
$drpy = Join-Path $repo 'server\drpy'
$out = Join-Path $tvDir 'app\src\main\assets\node-payload-drpy.zip'
# 中间产物放仓库 tmp/（AGENTS §0.1）：build/ 下的脚本会被 verify 当作
# 「构建目录里的一次性脚本」警告，而且 tmp/ 已在 .gitignore。
$tmp = Join-Path $repo 'tmp\build-drpy-payload'

if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

# ★ 不再手写文件清单：整棵 server/drpy 复制，只排除测试/本机依赖/缓存。
#   新增引擎、worker、lib 子目录会自动进载荷；文件集真源是 deploy/payloads/drpy.json。
$excludeDirs = @('tests', 'node_modules', '__pycache__', '.git')
Get-ChildItem $drpy -Force | Where-Object {
    -not $_.Name.StartsWith('.') -and
    -not ($_.PSIsContainer -and $excludeDirs -contains $_.Name)
} | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $tmp $_.Name) -Recurse -Force
}
foreach ($f in @('server.js', 'worker.js', 'host.js', 'sync-http.js', 'sync-http-worker.js')) {
    if (-not (Test-Path (Join-Path $tmp $f))) { throw "TV drpy 载荷缺 $f" }
}
# 随包 drpy 的引擎版本（单一真源 = drpy.manifest.json）。NodeService 在解压后
# 把这个值写进状态文件，设置页以它为「当前版本」与下载载荷的版本比较。
$drpyManifest = Join-Path $repo 'server\plugin-manifests\drpy.manifest.json'
if (-not (Test-Path $drpyManifest)) { throw "找不到 drpy manifest：$drpyManifest" }
$drpyVersion = [string](([IO.File]::ReadAllText($drpyManifest, [Text.Encoding]::UTF8) | ConvertFrom-Json).version)
Set-Content -Path (Join-Path $tmp 'engines-version.txt') -Encoding ASCII -NoNewline -Value $drpyVersion

Write-Host '  安装 drpy 依赖（npm ci --omit=dev）…' -ForegroundColor Cyan
Push-Location $tmp
try {
    # npm 的 warn 会写 stderr；PowerShell 5.1 会把它当 NativeCommandError，
    # 在 $ErrorActionPreference=Stop 下直接中断。走 cmd /c 重定向到日志，只看退出码。
    $npmLog = Join-Path $tmp 'npm-ci.log'
    cmd /c "npm ci --omit=dev --ignore-scripts --no-audit --no-fund > `"$npmLog`" 2>&1"
    if ($LASTEXITCODE -ne 0) {
        Get-Content $npmLog -Tail 30 | Write-Host
        throw 'npm ci 失败（检查 server/drpy/package-lock.json）'
    }
} finally {
    Pop-Location
}

# ---- undici 桩：nodejs-mobile 的 V8 没编 WASM，cheerio@1 依赖的真 undici 会抛 ----
$undici = Join-Path $tmp 'node_modules\undici'
if (Test-Path $undici) { Remove-Item $undici -Recurse -Force }
New-Item -ItemType Directory -Force -Path $undici | Out-Null
Set-Content -Path (Join-Path $undici 'package.json') -Encoding UTF8 -Value @'
{ "name": "undici", "version": "0.0.0-tv-stub", "main": "index.js" }
'@
Set-Content -Path (Join-Path $undici 'index.js') -Encoding UTF8 -Value @'
// TV 端内桩：nodejs-mobile 的 V8 无 WASM，真实 undici 一加载就抛。
// drpy 的抓取走 sync-http（worker_threads + http/https），不需要 undici。
function nope() { throw new Error('undici stubbed on TV: use sync-http'); }
module.exports = { fetch: nope, request: nope, Agent: nope, setGlobalDispatcher: nope };
'@

# ---- 裁 sourcemap / 测试目录 / web-streams 多分发格式（与 iOS 同款）----
Get-ChildItem (Join-Path $tmp 'node_modules') -Recurse -File -Filter '*.map' -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue
Get-ChildItem (Join-Path $tmp 'node_modules') -Recurse -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -in @('test', 'tests', 'docs', 'example', 'examples') } |
    Sort-Object { $_.FullName.Length } -Descending |
    ForEach-Object { Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
$wsp = Join-Path $tmp 'node_modules\web-streams-polyfill'
if (Test-Path $wsp) {
    foreach ($d in @('es6', 'es2018', 'ponyfill')) {
        $p = Join-Path $wsp $d
        if (Test-Path $p) { Remove-Item $p -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

# ---- 结构自检 ----
foreach ($need in @('server.js', 'node_modules\cheerio\package.json', 'node_modules\sync-fetch\package.json')) {
    if (-not (Test-Path (Join-Path $tmp $need))) { throw "载荷结构不对：缺 $need" }
}

if (Test-Path $out) { Remove-Item $out -Force }
# ★ 不能用 Compress-Archive：它把顶层文件排在 node_modules 之后，Android 的
#   ZipInputStream 解到尾部会丢 entry（park 载荷踩过）。这里显式控制顺序：
#   顶层文件 → lib → node_modules；entry 名统一 '/'。
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::Open($out, 'Create')
try {
    # 顶层文件先写（Android ZipInputStream 对尾部 entry 的兼容性），再写其余
    # 非 node_modules 文件（lib/、新增子目录），最后 node_modules。
    $nonNm = Get-ChildItem $tmp -Recurse -File |
        Where-Object {
            $_.FullName -notmatch '[\\/]node_modules[\\/]' -and
            $_.Name -ne 'npm-ci.log'
        } |
        Sort-Object { ($_.FullName.Substring($tmp.Length + 1) -split '[\\/]').Count }
    foreach ($file in $nonNm) {
        $rel = $file.FullName.Substring($tmp.Length + 1).Replace('\', '/')
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file.FullName, $rel, 'Optimal')
    }
    $nm = Join-Path $tmp 'node_modules'
    if (Test-Path $nm) {
        foreach ($file in Get-ChildItem $nm -Recurse -File) {
            $rel = $file.FullName.Substring($tmp.Length + 1).Replace('\', '/')
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file.FullName, $rel, 'Optimal')
        }
    }
} finally { $zip.Dispose() }

$mb = [math]::Round((Get-Item $out).Length / 1MB, 2)
if ($mb -gt 20) {
    Write-Host "  drpy 载荷偏大：${mb}MB > 20MB，先查 node_modules 新增大件" -ForegroundColor Yellow
}
Write-Host "  drpy 载荷: ${mb}MB → $out" -ForegroundColor Green
