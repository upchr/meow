# 打 TV 可下载的 drpy 引擎载荷（find 红果短剧 / B 站 / sync-http）
#
# 产物：server/build/plugins/drpy-engines/（build-release.ps1 再打成
# drpyengines-<ver>.zip）。文件集唯一真源是 deploy/payloads/drpy-engines.json，
# 不再在这里手写复制清单。
#
# 用法： pwsh -File server/build-payload-drpy-engines.ps1
param()

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $root
$src = Join-Path $root 'drpy'
$out = Join-Path $root 'build\plugins\drpy-engines'
$contractPath = Join-Path $repo 'deploy\payloads\drpy-engines.json'

if (-not (Test-Path $src)) { throw "找不到源码目录：$src" }
if (-not (Test-Path $contractPath)) { throw "找不到契约：$contractPath" }
$contract = [IO.File]::ReadAllText($contractPath, [Text.Encoding]::UTF8) | ConvertFrom-Json

if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force -Path $out | Out-Null

function Test-AnyMatch([string]$Rel, $Patterns) {
    foreach ($p in @($Patterns)) {
        if ($p -and ($Rel -like $p)) { return $true }
    }
    return $false
}

$count = 0
Get-ChildItem $src -Recurse -File -Force | ForEach-Object {
    $rel = $_.FullName.Substring($src.Length + 1).Replace('\', '/')
    if (Test-AnyMatch $rel $contract.exclude) { return }
    if (-not (Test-AnyMatch $rel $contract.include)) { return }
    $dst = Join-Path $out ($rel.Replace('/', '\'))
    $parent = Split-Path -Parent $dst
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item $_.FullName $dst -Force
    $count++
}

foreach ($req in @($contract.required)) {
    if (-not (Test-Path (Join-Path $out ($req.Replace('/', '\'))))) {
        throw "drpy-engines 载荷缺必需文件：$req"
    }
}

Write-Host "  drpy-engines 载荷: $count 个文件 → $out" -ForegroundColor Green