@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText('%~f0',[Text.Encoding]::UTF8); $i=$s.IndexOf('#'+'PS1'); iex $s.Substring($i)"
exit /b
#PS1
$ErrorActionPreference = 'Continue'
Write-Host 'PDF 도구 우클릭 메뉴를 설치합니다...'
$cmd = $null; $icon = $null; $how = ''; $seen = @()
$sh = New-Object -ComObject WScript.Shell
function Val($path, $name) { try { $p = Get-ItemProperty -LiteralPath $path -ErrorAction Stop; return [string]($p.$name) } catch { return $null } }

# 바로가기에서 앱 ID 알아내기
$appId = $null; $lnkCmd = $null; $lnkIcon = $null
foreach ($d in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:USERPROFILE\Desktop", "$env:OneDrive\Desktop", "$env:OneDrive\바탕 화면")) {
  if ($appId -or -not $d -or -not (Test-Path -LiteralPath $d)) { continue }
  foreach ($f in Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue) {
    $l = $sh.CreateShortcut($f.FullName)
    if ($f.BaseName -like '*PDF 도구*' -and $l.Arguments -match '--app-id=([a-z]+)') { $appId = $Matches[1]; $lnkCmd = "`"$($l.TargetPath)`" $($l.Arguments) `"%1`""; $lnkIcon = [string]$l.IconLocation; break }
  }
}
Write-Host "앱 ID: $appId"
$ok = { param($c) $c -and $c -like '*--app-id=*' -and (-not $appId -or $c -like "*$appId*") }
# 1) .pdf '연결 프로그램' 후보 목록에서 PDF 도구의 파일 열기 명령 찾기
foreach ($root in 'HKCU:\Software\Classes', 'HKLM:\Software\Classes') {
  if ($cmd) { break }
  $ow = "$root\.pdf\OpenWithProgids"
  if (-not (Test-Path -LiteralPath $ow)) { continue }
  foreach ($prog in (Get-Item -LiteralPath $ow).GetValueNames()) {
    if (-not $prog) { continue }
    $c = Val "HKCU:\Software\Classes\$prog\shell\open\command" '(default)'
    if (& $ok $c) { $cmd = $c; $icon = Val "HKCU:\Software\Classes\$prog\Application" 'ApplicationIcon'; $how = "연결 프로그램 후보: $prog"; break }
  }
}
# 1-2) 그래도 없으면 등록된 모든 명령에서 앱 ID로 찾기
if (-not $cmd -and $appId) {
  foreach ($k in Get-ChildItem -LiteralPath 'HKCU:\Software\Classes' -ErrorAction SilentlyContinue) {
    $n = $k.PSChildName; if ($n.StartsWith('.') -or $n -eq '*') { continue }
    $c = Val "HKCU:\Software\Classes\$n\shell\open\command" '(default)'
    if (& $ok $c) { $cmd = $c; $icon = Val "HKCU:\Software\Classes\$n\Application" 'ApplicationIcon'; $how = "등록 정보: $n"; break }
  }
}
if (-not $cmd) {
  Write-Host '(진단) .pdf 연결 프로그램 후보:'
  $ow = 'HKCU:\Software\Classes\.pdf\OpenWithProgids'
  if (Test-Path -LiteralPath $ow) { foreach ($prog in (Get-Item -LiteralPath $ow).GetValueNames()) { Write-Host "  $prog => $(Val "HKCU:\Software\Classes\$prog\shell\open\command" '(default)')" } }
}
# 2) 마지막 수단: 바로가기 명령 (파일이 안 넘어갈 수 있음)
if (-not $cmd -and $lnkCmd) {
  # 바로가기 명령에서 '주소 열기' 옵션(--app-url, --app-launch-source)을 빼야 Edge가 파일을 앱에 넘겨줌
  $c = $lnkCmd -replace '\s--app-url=\S+', '' -replace '\s--app-launch-source=\d+', '' -replace '\s*"%1"\s*$', ''
  $cmd = "$($c.TrimEnd()) -- `"%1`""; $icon = $lnkIcon; $how = '바로가기에서 만든 파일 열기 명령'
}
if (-not $cmd -or $cmd -notlike '*--app-id=*') {
  Write-Host 'PDF 도구 앱을 찾지 못했어요. 아래 내용을 알려주세요:'
  $seen | ForEach-Object { Write-Host "  $_" }
  Read-Host '엔터를 누르면 닫혀요'; exit 1
}
if ($cmd -notmatch '%1') { $cmd = "$cmd `"%1`"" }
if ($cmd -match '^\s*"([^"]+)"\s*(.*)$') { $exe = $Matches[1]; $rest = $Matches[2] } else { $exe = ($cmd.Trim() -split ' ')[0]; $rest = $cmd.Trim().Substring($exe.Length) }
if (-not $icon -or $icon -match '^\s*,') { $icon = $exe }

$base = 'HKCU:\Software\Classes\SystemFileAssociations\.pdf\shell'
$p = "$base\PDFTool.Open"
New-Item -Path "$p\command" -Force | Out-Null
Set-ItemProperty -LiteralPath $p -Name '(default)' -Value 'PDF 도구로 열기'
Set-ItemProperty -LiteralPath $p -Name 'Icon' -Value $icon
Set-ItemProperty -LiteralPath "$p\command" -Name '(default)' -Value $cmd
Remove-Item -LiteralPath "$base\PDFTool.Merge" -Recurse -Force -ErrorAction SilentlyContinue

# 합치기: '보내기' 메뉴 (선택한 파일을 한 번에 넘겨줌)
$argv = ($rest -replace '"%1"', '' -replace '%1', '').Trim()
if ($argv -notmatch '(^|\s)--$') { $argv = "$argv --" }
$sendTo = [Environment]::GetFolderPath('SendTo')
$lp = Join-Path $sendTo 'PDF 도구로 합치기.lnk'
Remove-Item -LiteralPath $lp -Force -ErrorAction SilentlyContinue
$lnk = $sh.CreateShortcut($lp)
$lnk.TargetPath = $exe; $lnk.Arguments = $argv; $lnk.IconLocation = [string]$icon
$lnk.Description = '선택한 PDF를 PDF 도구에서 합치기'
$lnk.Save()

Write-Host ''
Write-Host "찾은 방법: $how"
Write-Host "실행 명령: $cmd"
Write-Host ''
Write-Host '설치했어요.'
Write-Host ' - 열기: PDF 파일 Shift+우클릭 > PDF 도구로 열기'
Write-Host ' - 합치기: PDF 여러 개 선택 > Shift+우클릭 > 보내기 > PDF 도구로 합치기'
Read-Host '엔터를 누르면 닫혀요'
