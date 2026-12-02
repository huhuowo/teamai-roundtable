param([int]$Port,[switch]$Worker)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RoomWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$auto = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$cond = [System.Windows.Automation.PropertyCondition]
$windowFilter = $cond::new($auto::ClassNameProperty,'Chrome_WidgetWin_1')
$tabFilter = $cond::new($auto::ControlTypeProperty,[System.Windows.Automation.ControlType]::TabItem)
$editFilter = $cond::new($auto::ControlTypeProperty,[System.Windows.Automation.ControlType]::Edit)
$selectedPattern = [System.Windows.Automation.SelectionItemPattern]::Pattern
$valuePattern = [System.Windows.Automation.ValuePattern]::Pattern
function Select-RoundtableTab([int]$Port) {
$expected = '^(?:http://)?(?:127\.0\.0\.1|localhost):' + $Port + '(?:[/#?]|$)'
$title = if ($Port -eq 3846) { '^AI\s*圆桌厅堂' } else { '^AI\s*圆桌自由讨论沙龙' }
$windows = $auto::RootElement.FindAll($scope::Children,$windowFilter)
foreach ($w in $windows) {
  try {
    if ((Get-Process -Id $w.Current.ProcessId).ProcessName -notin @('msedge','chrome')) { continue }
    $tabs = $w.FindAll($scope::Descendants,$tabFilter)
    $original = $null
    $candidates = @()
    foreach ($tab in $tabs) {
      if ($tab.Current.Name -match $title) { $candidates += $tab }
      if ($tab.GetCurrentPattern($selectedPattern).Current.IsSelected) { $original = $tab }
    }
    foreach ($tab in $candidates) {
      $tab.GetCurrentPattern($selectedPattern).Select()
      for ($i=0;$i -lt 3;$i++) {
        Start-Sleep -Milliseconds 75
        $edits = $w.FindAll($scope::Descendants,$editFilter)
        foreach ($edit in $edits) {
          if ($edit.Current.Name -notmatch '地址和搜索栏|地址栏|網址列|Address and search bar|Search or enter web address') { continue }
          if ($edit.GetCurrentPattern($valuePattern).Current.Value -notmatch $expected) { continue }
          $hwnd = [IntPtr]$w.Current.NativeWindowHandle
          if ([RoomWindow]::IsIconic($hwnd)) { [void][RoomWindow]::ShowWindowAsync($hwnd,9) }
          [void][RoomWindow]::SetForegroundWindow($hwnd)
          if ([RoomWindow]::GetForegroundWindow() -ne $hwnd) {
            [void](New-Object -ComObject WScript.Shell).AppActivate($w.Current.Name)
            Start-Sleep -Milliseconds 100
          }
          if ($tab.GetCurrentPattern($selectedPattern).Current.IsSelected -and [RoomWindow]::GetForegroundWindow() -eq $hwnd) { return 'focused' }
          return 'selected'
        }
      }
    }
    if ($candidates.Count -and $original) { $original.GetCurrentPattern($selectedPattern).Select() }
  } catch { continue }
}
'missing'

}
if ($Worker) {
  while ($null -ne ($line = [Console]::ReadLine())) {
    [Console]::WriteLine((Select-RoundtableTab ([int]$line)))
  }
} else { Select-RoundtableTab $Port }
