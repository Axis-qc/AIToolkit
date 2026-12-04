# 一键跑测试。用项目自带的 venv 与 test/pytest.ini，避免每次手写命令。
#
#   .\run.ps1                 全量
#   .\run.ps1 -Filter 回滚     只跑名字含「回滚」的用例
#   .\run.ps1 -File test_entity_history.py
#   .\run.ps1 -Fast           跳过 slow 标记的重测试
param(
    [string]$Filter = "",
    [string]$File = "",
    [switch]$Fast
)

$ErrorActionPreference = 'Stop'

# 控制台是 GBK，测试里的中文结论会乱码
$env:PYTHONIOENCODING = 'utf-8'

$repo = Split-Path -Parent $PSScriptRoot
$python = Join-Path $repo 'backend\.venv\Scripts\python.exe'
$ini = Join-Path $PSScriptRoot 'pytest.ini'

if (-not (Test-Path $python)) {
    Write-Error "找不到虚拟环境解释器：$python"
}
if (-not (Test-Path $ini)) {
    Write-Error "找不到 pytest 配置：$ini"
}

# 从仓库根目录跑；测试目标显式传路径（ini 里的 testpaths 是相对 rootdir 解析的，
# 用 -c 指定 ini 后 rootdir 会变成 test/，testpaths 就指偏了）。
# conftest.py 会把 backend 加进 sys.path，所以不必 cd 到 backend。
Push-Location $repo
try {
    $args = @('-m', 'pytest', '-c', $ini, '-p', 'no:cacheprovider')
    if ($File) {
        $args += (Join-Path $PSScriptRoot $File)
    } else {
        $args += $PSScriptRoot
    }
    if ($Filter) { $args += @('-k', $Filter) }
    if ($Fast) { $args += @('-m', 'not slow') }

    Write-Host "→ $python $($args -join ' ')" -ForegroundColor Cyan
    & $python @args
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
