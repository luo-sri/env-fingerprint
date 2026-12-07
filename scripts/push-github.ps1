<#
.SYNOPSIS
    把本项目推送到你的 GitHub 仓库（首次推送 / 换仓库都用它）。

.DESCRIPTION
    做的事：
      1. 校验当前目录是 git 仓库、分支为 main；
      2. 校验仓库地址格式（https 或 ssh）；
      3. 设置 / 更新 origin；
      4. push 到 main 并建立跟踪。

    认证说明（重要）：
      - 用 HTTPS 地址时，Windows 的 Git Credential Manager 会弹出浏览器让你登录 GitHub，
        授权后凭据存入系统凭据管理器，不需要把 Token 写在命令行里（更安全）。
      - 用 SSH 地址时，需要本机已有 SSH key 并添加到 GitHub。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\push-github.ps1 -RepoUrl https://github.com/你的用户名/仓库名.git
#>
param(
    [Parameter(Mandatory = $true, HelpMessage = "GitHub 仓库地址，例如 https://github.com/user/repo.git")]
    [string]$RepoUrl,

    [string]$Branch = "main",

    [switch]$Force
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

function Fail([string]$msg) {
    Write-Host ""
    Write-Host "[失败] $msg" -ForegroundColor Red
    exit 1
}

Write-Host "=== 推送到 GitHub ===" -ForegroundColor Cyan
Write-Host "项目目录: $root"

Push-Location $root
try {
    git rev-parse --is-inside-work-tree 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "当前目录不是 git 仓库（缺少 .git）" }

    $cur = (git rev-parse --abbrev-ref HEAD).Trim()
    if ($cur -ne $Branch) {
        Write-Host "当前分支是 $cur，不是 $Branch。" -ForegroundColor Yellow
        if (-not $Force) { Fail "请先切换到 $Branch，或加 -Force 强制使用当前分支" }
        $Branch = $cur
    }

    if ($RepoUrl -notmatch '^(https://|git@)') {
        Fail "仓库地址必须以 https:// 或 git@ 开头（当前：$RepoUrl）"
    }
    if ($RepoUrl -match '\s') { Fail "仓库地址里不能有空格" }

    $dirty = git status --porcelain
    if ($dirty) {
        Write-Host ""
        Write-Host "注意：还有未提交的改动（不会自动提交）：" -ForegroundColor Yellow
        $dirty | Select-Object -First 10 | ForEach-Object { Write-Host "  $_" }
        Write-Host "如需一起推送，先执行： git add -A; git commit -m '说明'" -ForegroundColor Yellow
    }

    $existing = git remote get-url origin 2>$null
    if ($LASTEXITCODE -eq 0 -and $existing) {
        if ($existing.Trim() -ne $RepoUrl) {
            Write-Host "更新 origin: $existing -> $RepoUrl"
            git remote set-url origin $RepoUrl
        } else {
            Write-Host "origin 已是目标地址"
        }
    } else {
        Write-Host "添加 origin: $RepoUrl"
        git remote add origin $RepoUrl
    }

    Write-Host ""
    Write-Host "开始推送（HTTPS 地址会弹浏览器登录，请完成授权）..." -ForegroundColor Cyan
    git push -u origin $Branch

    if ($LASTEXITCODE -ne 0) {
        Write-Host ""
        Write-Host "push 失败。常见原因：" -ForegroundColor Red
        Write-Host "  1) 认证未完成：重新运行，或检查 Windows 凭据管理器里 github.com 的凭据"
        Write-Host "  2) 仓库不存在 / 用户名拼错：确认 $RepoUrl 能在浏览器打开"
        Write-Host "  3) 远端已有内容（README/LICENSE 等）：先 git pull --rebase origin $Branch 解决后再推"
        Write-Host "  4) 网络问题：GitHub 在国内可能不稳定，稍后重试或使用代理"
        exit 1
    }

    Write-Host ""
    Write-Host "推送成功。" -ForegroundColor Green
    Write-Host "仓库: $RepoUrl"
    Write-Host "分支: $Branch"
    Write-Host ""
    Write-Host "后续发安装包（可选，需已安装 gh CLI）：" -ForegroundColor Cyan
    Write-Host "  gh release create v2.4.5 dist/浏览器环境指纹插件-安装包-2.4.5.exe dist/浏览器环境指纹插件-便携版-2.4.5.exe --title v2.4.5"
}
finally {
    Pop-Location
}
