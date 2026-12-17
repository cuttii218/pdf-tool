@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText('%~f0',[Text.Encoding]::UTF8); $i=$s.IndexOf('#'+'PS1'); iex $s.Substring($i)"
exit /b
#PS1
$ErrorActionPreference = 'Continue'
Write-Host 'PDF 도구 우클릭 메뉴를 설치합니다...'
function Val($path, $name) { try { $p = Get-ItemProperty -LiteralPath $path -ErrorAction Stop; return [string]($p.$name) } catch { return $null } }

# 1) '연결 프로그램' 후보 중 PDF 도구(Edge가 Windows 앱으로 등록한 것)의 앱 ID(AUMID) 찾기
$aumid = $null; $icon = $null; $cands = @()
$progs = @()
foreach ($ow in 'HKCU:\Software\Classes\.pdf\OpenWithProgids', 'Registry::HKEY_CLASSES_ROOT\.pdf\OpenWithProgids') {
  if (Test-Path -LiteralPath $ow) { $progs += (Get-Item -LiteralPath $ow).GetValueNames() }
}
foreach ($prog in ($progs | Where-Object { $_ } | Select-Object -Unique)) {
  $app = "Registry::HKEY_CLASSES_ROOT\$prog\Application"
  $name = Val $app 'ApplicationName'; $id = Val $app 'AppUserModelID'
  $cands += "$prog | 이름: $name | ID: $id"
  if ($id -and ($name -like '*PDF 도구*' -or $name -like '*PDF*도구*')) { $aumid = $id; $icon = Val $app 'ApplicationIcon' }
}
if (-not $aumid) {
  # 이름이 '@{...}' 형태로 저장된 경우: Edge 웹앱 후보가 하나뿐이면 그것으로
  $web = $progs | Where-Object { $_ -like 'AppX*' } | ForEach-Object { Val "Registry::HKEY_CLASSES_ROOT\$_\Application" 'AppUserModelID' } | Where-Object { $_ }
  if (@($web).Count -eq 1) { $aumid = @($web)[0] }
}
Write-Host '연결 프로그램 후보:'; $cands | ForEach-Object { Write-Host "  $_" }
if (-not $aumid) { Write-Host 'PDF 도구를 찾지 못했어요. 위 목록을 알려주세요.'; Read-Host '엔터를 누르면 닫혀요'; exit 1 }
Write-Host "PDF 도구 앱 ID: $aumid"

# 2) 파일을 Windows 앱 실행 기능으로 넘겨주는 작은 실행 파일 만들기 (연결 프로그램과 같은 방식)
$dir = Join-Path $env:LOCALAPPDATA 'PDFTool'; New-Item -ItemType Directory -Force -Path $dir | Out-Null
$exe = Join-Path $dir 'pdftool-open.exe'
$src = @'
using System; using System.Runtime.InteropServices;
[ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAAM {
  [PreserveSig] int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string id, [MarshalAs(UnmanagedType.LPWStr)] string args, int opt, out uint pid);
  [PreserveSig] int ActivateForFile([MarshalAs(UnmanagedType.LPWStr)] string id, IntPtr items, [MarshalAs(UnmanagedType.LPWStr)] string verb, out uint pid);
  [PreserveSig] int ActivateForProtocol([MarshalAs(UnmanagedType.LPWStr)] string id, IntPtr items, out uint pid);
}
[ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")] class AAM {}
static class P {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern IntPtr ILCreateFromPathW(string p);
  [DllImport("shell32.dll")] static extern int SHCreateShellItemArrayFromIDLists(uint n, IntPtr[] l, out IntPtr a);
  [STAThread] static int Main(string[] a) {
    if (a.Length < 2) return 1;
    var ids = new System.Collections.Generic.List<IntPtr>();
    for (int i = 1; i < a.Length; i++) { var p = ILCreateFromPathW(System.IO.Path.GetFullPath(a[i])); if (p != IntPtr.Zero) ids.Add(p); }
    if (ids.Count == 0) return 2;
    IntPtr arr; if (SHCreateShellItemArrayFromIDLists((uint)ids.Count, ids.ToArray(), out arr) != 0) return 3;
    uint pid; int hr = ((IAAM)new AAM()).ActivateForFile(a[0], arr, "open", out pid);
    return hr == 0 ? 0 : 4;
  }
}
'@
try {
  Add-Type -TypeDefinition $src -OutputAssembly $exe -OutputType WindowsApplication -ErrorAction Stop
} catch { Write-Host "실행 파일을 만들지 못했어요: $($_.Exception.Message)"; Read-Host '엔터를 누르면 닫혀요'; exit 1 }
if (-not $icon -or $icon -match '^\s*@') { $icon = "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe,0" }

# 3) 우클릭 '열기' + '보내기' 합치기 등록
$cmd = "`"$exe`" `"$aumid`" `"%1`""
$base = 'HKCU:\Software\Classes\SystemFileAssociations\.pdf\shell'
$p = "$base\PDFTool.Open"
New-Item -Path "$p\command" -Force | Out-Null
Set-ItemProperty -LiteralPath $p -Name '(default)' -Value 'PDF 도구로 열기'
Set-ItemProperty -LiteralPath $p -Name 'Icon' -Value $icon
Set-ItemProperty -LiteralPath "$p\command" -Name '(default)' -Value $cmd
Remove-Item -LiteralPath "$base\PDFTool.Merge" -Recurse -Force -ErrorAction SilentlyContinue
$sh = New-Object -ComObject WScript.Shell
$lp = Join-Path ([Environment]::GetFolderPath('SendTo')) 'PDF 도구로 합치기.lnk'
Remove-Item -LiteralPath $lp -Force -ErrorAction SilentlyContinue
$lnk = $sh.CreateShortcut($lp); $lnk.TargetPath = $exe; $lnk.Arguments = "`"$aumid`""; $lnk.IconLocation = [string]$icon
$lnk.Description = '선택한 PDF를 PDF 도구에서 합치기'; $lnk.Save()

Write-Host ''
Write-Host "실행 명령: $cmd"
Write-Host '설치했어요.'
Write-Host ' - 열기: PDF 파일 Shift+우클릭 > PDF 도구로 열기'
Write-Host ' - 합치기: PDF 여러 개 선택 > Shift+우클릭 > 보내기 > PDF 도구로 합치기'
Read-Host '엔터를 누르면 닫혀요'
