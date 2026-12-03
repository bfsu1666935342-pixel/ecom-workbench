# 打包成可分发的 zip
# 用法：powershell -ExecutionPolicy Bypass -File .\build.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$version = '1.0.0'
try {
  $cfg = Get-Content (Join-Path $root 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($cfg.version) { $version = $cfg.version }
} catch { }

$node = Join-Path $root 'runtime\node.exe'
if (-not (Test-Path $node)) {
  Write-Host 'runtime/node.exe 不存在，正在准备 Node 运行时...'
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\prepare-runtime.ps1')
  if (-not (Test-Path $node)) { throw 'Node 运行时准备失败，无法打包' }
}

$stage = Join-Path $root '_dist\EcomWorkbench'
$dist = Join-Path $root 'dist'
$zip = Join-Path $dist ("EcomWorkbench-v$version.zip")

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
New-Item -ItemType Directory -Force -Path $dist | Out-Null

$items = @('Start.bat', '启动.bat', '停止工作台.bat', 'silent-start.vbs', 'README.md', 'config.json', 'app', 'server', 'skills', 'runtime', 'docs', 'deploy')
foreach ($item in $items) {
  $src = Join-Path $root $item
  if (-not (Test-Path $src)) { continue }
  Copy-Item $src (Join-Path $stage $item) -Recurse -Force
}

# 外部技能目录（config.json 的 extraSkillsDirs）在打包时快照进 skills/，
# 这样发出去的包里技能是全的，而对方电脑上不需要存在那个外部目录。
#
# 技能的唯一来源是 ecom-skills 仓库；工作台仓库的 skills/ 只放说明文件。
# 如果这里找不到外部仓库，直接报错——否则会发出一个「没有技能/员工」的空包。
$extraDirs = @()
if ($cfg -and $cfg.extraSkillsDirs) { $extraDirs = @($cfg.extraSkillsDirs) }
$foundSkills = 0
$foundAgents = 0
foreach ($rel in $extraDirs) {
  if (-not $rel) { continue }
  $src = Join-Path $root $rel
  if (-not (Test-Path $src)) {
    Write-Host "跳过不存在的技能目录：$rel"
    continue
  }
  $dstSkills = Join-Path $stage 'skills'
  New-Item -ItemType Directory -Force -Path $dstSkills | Out-Null
  # 只复制技能目录，跳过 .git、README、.gitignore 这些仓库文件
  Get-ChildItem $src -Directory -Force | Where-Object { $_.Name -notlike '.*' } | ForEach-Object {
    $metaFile = Join-Path $_.FullName 'skill.json'
    $skip = $false
    if (Test-Path $metaFile) {
      try {
        $meta = Get-Content $metaFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($meta.status -eq 'dsh-only') { $skip = $true }
      } catch { }
    }
    if ($skip) {
      Write-Host "跳过 dsh-only 技能：$($_.Name)"
    } else {
      Copy-Item $_.FullName (Join-Path $dstSkills $_.Name) -Recurse -Force
      $foundSkills += 1
    }
  }
  # 员工（agents/）也要一起进包，否则别人装完一个员工都没有
  $agentsSrc = Join-Path $src 'agents'
  if (Test-Path $agentsSrc) {
    $dstAgents = Join-Path $dstSkills 'agents'
    New-Item -ItemType Directory -Force -Path $dstAgents | Out-Null
    Get-ChildItem $agentsSrc -Directory -Force | Where-Object { $_.Name -notlike '.*' } | ForEach-Object {
      Copy-Item $_.FullName (Join-Path $dstAgents $_.Name) -Recurse -Force
      $foundAgents += 1
    }
    Write-Host "已快照员工 $foundAgents 名"
  }
  Write-Host "已合并外部技能目录：$rel"
}

if ($foundSkills -eq 0) {
  throw "打包中止：没有找到任何技能（检查 extraSkillsDirs 指向的 ecom-skills 仓库是否存在）"
}
if ($foundAgents -eq 0) {
  Write-Host "警告：没有找到员工目录（agents/），包里将没有预设员工"
}

# 不带个人数据、不带截图、不带测试
foreach ($junk in @('data', 'workspace', 'tests', 'scripts', 'node_modules')) {
  $p = Join-Path $stage $junk
  if (Test-Path $p) { Remove-Item $p -Recurse -Force }
}
Get-ChildItem (Join-Path $stage 'docs') -Filter '*.png' -ErrorAction SilentlyContinue | Remove-Item -Force

# 空目录占位，保证首次启动能创建
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'workspace') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'data') | Out-Null
Set-Content -Path (Join-Path $stage 'workspace\.keep') -Value '' -Encoding UTF8
Set-Content -Path (Join-Path $stage 'data\.keep') -Value '' -Encoding UTF8

if (Test-Path $zip) { Remove-Item $zip -Force }
Write-Host "正在压缩（约 100MB，需要一点时间）..."
Compress-Archive -Path $stage -DestinationPath $zip -CompressionLevel Optimal
$size = [math]::Round((Get-Item $zip).Length / 1MB, 1)
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash
$hashFile = Join-Path $dist 'SHA256.txt'
Set-Content -Path $hashFile -Value ("$hash  $(Split-Path $zip -Leaf)") -Encoding ASCII
Write-Host ""
Write-Host "完成：$zip"
Write-Host "SHA256：$hash"
Write-Host "大小：$size MB"
Write-Host ""
Write-Host "分发前检查："
Write-Host "  1. 不要把 data/、workspace/ 里的个人内容打进去"
Write-Host "  2. 不要把 API Key 写进 config.json"
Write-Host "  3. 对方解压后双击 Start.bat 即可"
