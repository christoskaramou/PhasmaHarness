[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$AppFolder,
    [string]$Executable,
    [string]$LogFile,
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$ExtraArgs = @()
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ([string]::IsNullOrWhiteSpace($AppFolder)) {
    $AppFolder = Split-Path -LiteralPath $PSScriptRoot
}
if ([string]::IsNullOrWhiteSpace($Executable)) {
    $Executable = Join-Path $AppFolder 'node_modules\electron\dist\electron.exe'
}
if (-not [IO.File]::Exists($Executable)) {
    throw "Executable not found: $Executable"
}
if ([string]::IsNullOrWhiteSpace($LogFile)) {
    $dataDir = if (-not [string]::IsNullOrWhiteSpace($env:PHASMA_HARNESS_DATA_DIR)) {
        $env:PHASMA_HARNESS_DATA_DIR
    } else {
        Join-Path $env:APPDATA 'Phasma Harness'
    }
    $LogFile = Join-Path $dataDir 'logs\stderr.log'
}

try {
    $logDir = [IO.Path]::GetDirectoryName($LogFile)
    if (-not [string]::IsNullOrWhiteSpace($logDir)) {
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    }
} catch {}

# Rotate stderr.log before opening when it exceeds 1 MB, keeping .1 and .2 (matching src/log.cjs).
try {
    if ([IO.File]::Exists($LogFile) -and ([IO.FileInfo]::new($LogFile)).Length -gt 1048576) {
        for ($i = 2; $i -ge 1; $i--) {
            $from = if ($i -eq 1) { $LogFile } else { "$LogFile.$($i - 1)" }
            $to = "$LogFile.$i"
            try {
                if ([IO.File]::Exists($from)) {
                    if ([IO.File]::Exists($to)) { [IO.File]::Delete($to) }
                    [IO.File]::Move($from, $to)
                }
            } catch {}
        }
    }
} catch {}

# Preserve Launch Phasma Harness.vbs behavior: never launch Electron in Node mode.
[Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $null)

function Quote-WinArg([string]$Value) {
    if ($null -eq $Value) { return '""' }
    $escaped = $Value -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

$argList = New-Object System.Collections.Generic.List[string]
$argList.Add((Quote-WinArg $Executable))
$argList.Add((Quote-WinArg $AppFolder))
foreach ($arg in @($ExtraArgs)) {
    if ($null -ne $arg) { $argList.Add((Quote-WinArg $arg)) }
}
$commandLine = $argList -join ' '

if (-not ('PhasmaWinLauncher' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class PhasmaWinLauncher
{
    private const uint FILE_APPEND_DATA = 0x0004;
    private const uint FILE_SHARE_ALL = 0x00000007; // READ | WRITE | DELETE
    private const uint OPEN_ALWAYS = 4;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        ref SECURITY_ATTRIBUTES lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList,
        int dwAttributeCount,
        int dwFlags,
        ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList,
        uint dwFlags,
        IntPtr attribute,
        IntPtr lpValue,
        IntPtr cbSize,
        IntPtr lpPreviousValue,
        IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static void Launch(string executable, string commandLine, string workingDirectory, string logFile)
    {
        IntPtr hLog = INVALID_HANDLE_VALUE;
        IntPtr attrList = IntPtr.Zero;
        IntPtr handleBuf = IntPtr.Zero;
        bool attrInitialized = false;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try
        {
            SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES
            {
                nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
                lpSecurityDescriptor = IntPtr.Zero,
                bInheritHandle = 1,
            };
            hLog = CreateFileW(
                logFile,
                FILE_APPEND_DATA,
                FILE_SHARE_ALL,
                ref sa,
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                IntPtr.Zero);

            bool hasLog = hLog != INVALID_HANDLE_VALUE && hLog != IntPtr.Zero;
            STARTUPINFOEX siEx = new STARTUPINFOEX();
            uint flags = CREATE_NO_WINDOW;
            if (hasLog)
            {
                IntPtr attrSize = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
                attrList = Marshal.AllocHGlobal(attrSize);
                if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                attrInitialized = true;
                handleBuf = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(handleBuf, hLog);
                if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleBuf, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
                siEx.StartupInfo.hStdInput = IntPtr.Zero;
                siEx.StartupInfo.hStdOutput = IntPtr.Zero;
                siEx.StartupInfo.hStdError = hLog;
                siEx.lpAttributeList = attrList;
                flags |= EXTENDED_STARTUPINFO_PRESENT;
            }
            else
            {
                siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            }

            StringBuilder cmd = new StringBuilder(commandLine);
            if (!CreateProcessW(
                executable,
                cmd,
                IntPtr.Zero,
                IntPtr.Zero,
                hasLog,
                flags,
                IntPtr.Zero,
                workingDirectory,
                ref siEx,
                out pi))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        }
        finally
        {
            if (attrInitialized) DeleteProcThreadAttributeList(attrList);
            if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
            if (handleBuf != IntPtr.Zero) Marshal.FreeHGlobal(handleBuf);
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (hLog != INVALID_HANDLE_VALUE && hLog != IntPtr.Zero) CloseHandle(hLog);
        }
    }
}
'@
}

[PhasmaWinLauncher]::Launch($Executable, $commandLine, $AppFolder, $LogFile)
