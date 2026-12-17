@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText('%~f0',[Text.Encoding]::UTF8); $i=$s.IndexOf('#'+'PS1'); iex $s.Substring($i)"
exit /b
#PS1
$base = 'HKCU:\Software\Classes\SystemFileAssociations\.pdf\shell'
foreach ($v in 'PDFTool.Open', 'PDFTool.Merge') { Remove-Item -LiteralPath "$base\$v" -Recurse -Force -ErrorAction SilentlyContinue }
Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath('SendTo')) 'PDF 도구로 합치기.lnk') -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA 'PDFTool') -Recurse -Force -ErrorAction SilentlyContinue
Write-Host 'PDF 도구 우클릭 메뉴를 지웠어요.'
Read-Host '엔터를 누르면 닫혀요'
