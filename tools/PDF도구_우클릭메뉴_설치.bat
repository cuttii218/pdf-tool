@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText('%~f0',[Text.Encoding]::UTF8); $i=$s.IndexOf('#'+'PS1'); iex $s.Substring($i)"
exit /b
#PS1
$ErrorActionPreference = 'Continue'
Write-Host 'PDF 도구 우클릭 메뉴를 설치합니다...'
$cmd = $null; $icon = $null; $how = ''; $seen = @()
$sh = New-Object -ComObject WScript.Shell
function Val($path, $name) { try { $p = Get-ItemProperty -LiteralPath $path -ErrorAction Stop; return [string]($p.$name) } catch { return $null } }

# 1) Edge가 '연결 프로그램'(파일 열기)용으로 등록한 명령 (앱 이름이 PDF 도구이고 --app-id 가 있는 것)
foreach ($k in Get-ChildItem -LiteralPath 'HKCU:\Software\Classes' -ErrorAction SilentlyContinue) {
  $n = $k.PSChildName
  if ($n.StartsWith('.') -or $n -eq '*') { continue }
  $an = Val "HKCU:\Software\Classes\$n\Application" 'ApplicationName'
  if ($an -and $an -like '*PDF 도구*') {
    $c = Val "HKCU:\Software\Classes\$n\shell\open\command" '(default)'
    if ($c -and $c -like '*--app-id=*') {
      $cmd = $c; $icon = Val "HKCU:\Software\Classes\$n\Application" 'ApplicationIcon'; $how = "연결 프로그램 등록: $n"; break
    }
  }
}
# 2) 못 찾으면 "PDF 도구" 바로가기에서 읽기
if (-not $cmd) {
  $dirs = @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:USERPROFILE\Desktop", "$env:OneDrive\Desktop", "$env:OneDrive\바탕 화면")
  foreach ($d in $dirs) {
    if ($cmd -or -not $d -or -not (Test-Path -LiteralPath $d)) { continue }
    foreach ($f in Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue) {
      $l = $sh.CreateShortcut($f.FullName)
      if ($l.Arguments -like '*--app-id=*') { $seen += "$($f.BaseName) | $($l.Arguments)" }
      if ($f.BaseName -like '*PDF 도구*' -and $l.Arguments -like '*--app-id=*') {
        $cmd = "`"$($l.TargetPath)`" $($l.Arguments) `"%1`""; $icon = [string]$l.IconLocation; $how = "바로가기: $($f.Name)"; break
      }
    }
  }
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
