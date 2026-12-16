@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText('%~f0',[Text.Encoding]::UTF8); $i=$s.IndexOf('#'+'PS1'); iex $s.Substring($i)"
exit /b
#PS1
$ErrorActionPreference = 'Continue'
Write-Host 'PDF 도구 우클릭 메뉴를 설치합니다...'
$cmd = $null; $icon = $null; $how = ''; $seen = @()
$sh = New-Object -ComObject WScript.Shell
# 1) Edge가 '연결 프로그램'(파일 열기)용으로 등록한 명령 — 파일을 넘기는 형식이 정확함
$regCmds = @()
if ($true) {
  foreach ($k in Get-ChildItem 'HKCU:\Software\Classes' -ErrorAction SilentlyContinue) {
    if ($k.PSChildName.StartsWith('.')) { continue }
    $an = (Get-ItemProperty -Path "$($k.PSPath)\Application" -ErrorAction SilentlyContinue).ApplicationName
    if ($an -and $an -like '*PDF 도구*') {
      $c = (Get-ItemProperty -Path "$($k.PSPath)\shell\open\command" -ErrorAction SilentlyContinue).'(default)'
      $regCmds += "$($k.PSChildName) | $c"
      if ($c -and -not $cmd) { $cmd = $c; $icon = (Get-ItemProperty -Path "$($k.PSPath)\Application" -ErrorAction SilentlyContinue).ApplicationIcon; $how = "연결 프로그램 등록: $($k.PSChildName)" }
    }
  }
}
# 2) 못 찾으면 "PDF 도구" 바로가기에서 실행 명령 읽기
$dirs = @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:ProgramData\Microsoft\Windows\Start Menu\Programs", "$env:USERPROFILE\Desktop", "$env:OneDrive\Desktop", "$env:OneDrive\바탕 화면", "$env:PUBLIC\Desktop", "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch")
foreach ($d in $dirs) {
  if ($cmd -or -not $d -or -not (Test-Path $d)) { continue }
  foreach ($f in Get-ChildItem $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue) {
    $l = $sh.CreateShortcut($f.FullName)
    if ($l.Arguments -like '*--app-id=*') { $seen += "$($f.BaseName) | $($l.Arguments)" }
    if ($f.BaseName -like '*PDF 도구*' -and $l.Arguments -like '*--app-id=*') {
      $cmd = "`"$($l.TargetPath)`" $($l.Arguments) `"%1`""
      $icon = $l.IconLocation; $how = "바로가기: $($f.FullName)"; break
    }
  }
}
if (-not $cmd) {
  Write-Host 'PDF 도구 앱을 찾지 못했어요.'
  Write-Host '아래 목록을 복사해서 알려주세요 (Edge 앱 바로가기 목록):'
  $seen | ForEach-Object { Write-Host "  $_" }
  $regCmds | ForEach-Object { Write-Host "  [등록] $_" }
  if (-not $seen) { Write-Host '  (Edge 앱 바로가기가 하나도 없어요)' }
  Read-Host '엔터를 누르면 닫혀요'; exit 1
}
if ($cmd -notmatch '%1') { $cmd = "$cmd `"%1`"" }
if (-not $icon -or $icon -match '^,') { $icon = ($cmd -replace '^"([^"]+)".*$', '$1') }
$base = 'HKCU:\Software\Classes\SystemFileAssociations\.pdf\shell'
# 열기: 우클릭 메뉴 (파일 하나씩)
$p = "$base\PDFTool.Open"
New-Item -Path "$p\command" -Force | Out-Null
Set-ItemProperty -Path $p -Name '(default)' -Value 'PDF 도구로 열기'
Set-ItemProperty -Path $p -Name 'Icon' -Value $icon
Set-ItemProperty -Path "$p\command" -Name '(default)' -Value $cmd
# 예전 방식 합치기 메뉴는 지움 (파일이 하나씩 따로 들어가서 꼬임)
Remove-Item -Path "$base\PDFTool.Merge" -Recurse -Force -ErrorAction SilentlyContinue
# 합치기: '보내기' 메뉴 — 선택한 파일을 한 번에 모두 넘겨줌
if ($cmd -match '^"([^"]+)"\s*(.*)$') { $exe = $Matches[1]; $argv = $Matches[2] } else { $exe = ($cmd -split ' ')[0]; $argv = $cmd.Substring($exe.Length) }
$argv = ($argv -replace '"%1"', '' -replace '%1', '').Trim()
$sendTo = [Environment]::GetFolderPath('SendTo')
$lnk = $sh.CreateShortcut((Join-Path $sendTo 'PDF 도구로 합치기.lnk'))
$lnk.TargetPath = $exe; $lnk.Arguments = $argv
if ($icon) { $lnk.IconLocation = $icon }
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
