# Collapse / restore the Chromium window launched by Playwright.
#
# Usage:
#   powershell -File window.ps1 -UserDataDir "C:\path\.ks_profile" -Action minimize
#
# Actions: minimize | hide | restore | find
#
# How it works: match Chromium processes by --user-data-dir, then enumerate
# windows to find the one whose class is Chrome_WidgetWin_1. Matching by
# title is unreliable -- several Chromium instances often run at once and
# their titles collide.
#
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads scripts
# without a BOM using the system ANSI code page, so non-ASCII characters
# get mis-decoded and break the parser.

param(
    [Parameter(Mandatory = $true)][string]$UserDataDir,
    [ValidateSet('minimize', 'hide', 'restore', 'find')][string]$Action = 'minimize'
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public class DanmakuWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@

function Get-ChromePids([string]$dir) {
    $target = ''
    try { $target = [System.IO.Path]::GetFullPath($dir).TrimEnd('\') } catch { return @() }

    # Chromium-family browsers use different executable names: Playwright's
    # bundled build is chrome.exe, system Edge is msedge.exe, system Chrome is
    # chrome.exe again. Matching only chrome.exe means that when the packaged
    # app falls back to a system browser, NO window is found at all -- so the
    # QR code never comes to the foreground and login appears to fail.
    $names = @('chrome.exe', 'msedge.exe', 'brave.exe', 'chromium.exe')

    $found = @()
    foreach ($name in $names) {
        foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name='$name'")) {
            $cmd = $proc.CommandLine
            if (-not $cmd) { continue }
            if ($cmd -notlike '*--user-data-dir=*') { continue }
            $matched = $false
            foreach ($part in ($cmd -split '\s+')) {
                if ($part -like '--user-data-dir=*') {
                    $value = $part.Substring(16).Trim('"')
                    try {
                        $full = [System.IO.Path]::GetFullPath($value).TrimEnd('\')
                        if ($full -eq $target) { $matched = $true }
                    } catch { }
                }
            }
            if ($matched) { $found += [int]$proc.ProcessId }
        }
    }
    return $found
}

function Find-ChromeWindow([int[]]$pids) {
    $script:foundHwnd = [IntPtr]::Zero
    if (-not $pids -or $pids.Count -eq 0) { return $script:foundHwnd }

    $callback = [DanmakuWin32+EnumWindowsProc] {
        param([IntPtr]$hWnd, [IntPtr]$lParam)
        $procId = 0
        [void][DanmakuWin32]::GetWindowThreadProcessId($hWnd, [ref]$procId)
        if ($pids -contains $procId) {
            $sb = New-Object System.Text.StringBuilder 256
            [void][DanmakuWin32]::GetClassName($hWnd, $sb, $sb.Capacity)
            if ($sb.ToString() -eq 'Chrome_WidgetWin_1') {
                $script:foundHwnd = $hWnd
                return $false
            }
        }
        return $true
    }
    [void][DanmakuWin32]::EnumWindows($callback, [IntPtr]::Zero)
    return $script:foundHwnd
}

$pids = @(Get-ChromePids $UserDataDir)
if ($pids.Count -eq 0) {
    Write-Output '{"ok":false,"error":"no-process"}'
    exit 0
}

$hwnd = Find-ChromeWindow $pids
if ($hwnd -eq [IntPtr]::Zero) {
    Write-Output '{"ok":false,"error":"no-window"}'
    exit 0
}

switch ($Action) {
    'minimize' {
        [void][DanmakuWin32]::ShowWindow($hwnd, 6)
    }
    'hide' {
        [void][DanmakuWin32]::ShowWindow($hwnd, 0)
    }
    'restore' {
        if (-not [DanmakuWin32]::IsWindowVisible($hwnd)) {
            [void][DanmakuWin32]::ShowWindow($hwnd, 5)
        }
        [void][DanmakuWin32]::ShowWindow($hwnd, 9)
        [void][DanmakuWin32]::SetForegroundWindow($hwnd)
    }
    'find' {
        # probe only, do not touch the window
    }
}

Write-Output '{"ok":true}'
