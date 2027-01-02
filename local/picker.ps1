$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class CinecoveDialog {
    private delegate bool WindowCallback(IntPtr window, IntPtr parameter);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern bool EnumThreadWindows(uint threadId, WindowCallback callback, IntPtr parameter);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr window);

    private static readonly IntPtr Topmost = new IntPtr(-1);
    private const uint KeepPositionAndSize = 0x0001 | 0x0002;

    public static bool RaisePicker() {
        bool raised = false;
        EnumThreadWindows(GetCurrentThreadId(), delegate (IntPtr window, IntPtr parameter) {
            var name = new StringBuilder(32);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() != "#32770" || !IsWindowVisible(window)) return true;

            raised = SetWindowPos(window, Topmost, 0, 0, 0, 0, KeepPositionAndSize);
            if (raised) SetForegroundWindow(window);
            return !raised;
        }, IntPtr.Zero);
        return raised;
    }
}
"@

[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.TopMost = $true

$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = 'Cinecove - Select a video'
$dialog.Filter = 'Video|*.mkv;*.mp4;*.mov;*.m4v;*.webm'

# WinForms timers run on the dialog thread while the native modal loop is open.
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 80
$timer.Add_Tick({
    if ([CinecoveDialog]::RaisePicker()) { $timer.Stop() }
})

try {
    $owner.Show()
    $timer.Start()
    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.FileName)))
    }
} finally {
    $timer.Dispose()
    $dialog.Dispose()
    $owner.Dispose()
}
