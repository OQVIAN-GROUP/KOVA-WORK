param([Parameter(Mandatory = $true)][string]$StatePath)

# Controlled Windows fixture for DeskDive recipe tests.
# A small WinForms window with one multiline TextBox writes its current text to
# $StatePath every 200 ms so the test can verify what desktop automation typed.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Background QA harnesses are often blocked from SetForegroundWindow by the
# Windows foreground lock (another app owns the foreground). Attach to the
# current foreground thread's input queue first, then raise the fixture.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class KovaFixtureForeground {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@

$script:statePath = $StatePath
$form = New-Object System.Windows.Forms.Form
$form.Text = "KOVA DeskDive Fixture"
$form.Width = 760
$form.Height = 430
$form.StartPosition = "CenterScreen"
$form.TopMost = $true

$box = New-Object System.Windows.Forms.TextBox
$box.Multiline = $true
$box.Dock = "Fill"
$box.Font = New-Object System.Drawing.Font("Consolas", 14)
$box.Text = "Status: PENDING`r`n"
$script:box = $box
$form.Controls.Add($box)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 200
$timer.Add_Tick({
    try {
        [System.IO.File]::WriteAllText($script:statePath, $script:box.Text)
    } catch {
    }
})
$timer.Start()

$form.Add_Shown({
    $handle = $form.Handle
    try {
        $fg = [KovaFixtureForeground]::GetForegroundWindow()
        $fgThread = [KovaFixtureForeground]::GetWindowThreadProcessId($fg, [IntPtr]::Zero)
        $thisThread = [KovaFixtureForeground]::GetCurrentThreadId()
        [KovaFixtureForeground]::AttachThreadInput($thisThread, $fgThread, $true) | Out-Null
        [KovaFixtureForeground]::ShowWindow($handle, 9) | Out-Null
        [KovaFixtureForeground]::BringWindowToTop($handle) | Out-Null
        [KovaFixtureForeground]::SetForegroundWindow($handle) | Out-Null
        [KovaFixtureForeground]::AttachThreadInput($thisThread, $fgThread, $false) | Out-Null
    } catch {
        # Best-effort; $form.Activate() below is the previous behaviour.
    }
    $form.Activate()
    $script:box.Focus()
    $script:box.SelectionStart = $script:box.Text.Length
})

[System.Windows.Forms.Application]::Run($form)
