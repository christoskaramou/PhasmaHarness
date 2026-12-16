param([uint32]$RunnerPid, [string]$PipeName, [ValidatePattern('^[a-f0-9]{64}$')][string]$JobName)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class HarnessJob
{
    private const uint FILE_APPEND_DATA = 0x0004;
    private const uint FILE_SHARE_ALL = 0x00000007;
    private const uint OPEN_ALWAYS = 4;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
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
    public struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct BasicLimits
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ExtendedLimits
    {
        public BasicLimits BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Accounting
    {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long ThisPeriodUserTime;
        public long ThisPeriodKernelTime;
        public uint TotalPageFaultCount;
        public uint TotalProcesses;
        public uint ActiveProcesses;
        public uint TotalTerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr job, int informationClass,
        ref ExtendedLimits information, uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool QueryInformationJobObject(IntPtr job, int informationClass,
        out Accounting information, uint size, IntPtr returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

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
    public static extern bool CloseHandle(IntPtr handle);

    public static void StartWithStderr(string executable, string commandLine, string workingDirectory, string logFile)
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

$job = [IntPtr]::Zero
$runnerHandle = [IntPtr]::Zero
$installer = $null
$relaunch = $null
$control = $null
try {
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while ($true) {
        $job = [HarnessJob]::CreateJobObject([IntPtr]::Zero, ('Global\PhasmaHarness-' + $JobName))
        if ($job -eq [IntPtr]::Zero) { throw 'Could not open the runner lifetime job.' }
        $previous = [HarnessJob+Accounting]::new()
        if (-not [HarnessJob]::QueryInformationJobObject($job, 1, [ref]$previous,
                [Runtime.InteropServices.Marshal]::SizeOf($previous), [IntPtr]::Zero)) {
            throw 'Could not verify the previous runner job.'
        }
        if ($previous.ActiveProcesses -eq 0) { break }
        # Do not keep the old job alive while its monitor closes its last handle.
        [void][HarnessJob]::CloseHandle($job)
        $job = [IntPtr]::Zero
        if ([DateTime]::UtcNow -ge $deadline) { throw 'The previous runner has not finished cleanup. No work was started.' }
        Start-Sleep -Milliseconds 50
    }
    $limits = [HarnessJob+ExtendedLimits]::new()
    $basicLimits = [HarnessJob+BasicLimits]::new()
    $basicLimits.LimitFlags = 0x2000 # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    $limits.BasicLimitInformation = $basicLimits
    $size = [Runtime.InteropServices.Marshal]::SizeOf($limits)
    if (-not [HarnessJob]::SetInformationJobObject($job, 9, [ref]$limits, $size)) {
        throw [ComponentModel.Win32Exception]::new()
    }
    $runnerHandle = [HarnessJob]::OpenProcess(0x100101, $false, $RunnerPid)
    if ($runnerHandle -eq [IntPtr]::Zero) { throw [ComponentModel.Win32Exception]::new() }
    $runnerPath = (Get-Process -Id $RunnerPid).Path

    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $security = [IO.Pipes.PipeSecurity]::new()
    $security.SetAccessRuleProtection($true, $false)
    $security.SetOwner($user)
    $security.AddAccessRule([IO.Pipes.PipeAccessRule]::new($user, [IO.Pipes.PipeAccessRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
    $control = [IO.Pipes.NamedPipeServerStream]::new($PipeName, [IO.Pipes.PipeDirection]::InOut, 1,
        [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::Asynchronous, 4096, 4096, $security)
    $connection = $control.BeginWaitForConnection($null, $null)
    if (-not $connection.AsyncWaitHandle.WaitOne(10000)) { throw 'Runner pipe connection timed out.' }
    $control.EndWaitForConnection($connection)
    $clientPid = [uint32]0
    if (-not [HarnessJob]::GetNamedPipeClientProcessId($control.SafePipeHandle.DangerousGetHandle(), [ref]$clientPid) -or $clientPid -ne $RunnerPid) {
        throw 'The private pipe client is not the runner.'
    }
    $encoding = [Text.UTF8Encoding]::new($false)
    $reader = [IO.StreamReader]::new($control, $encoding, $false, 4096, $true)
    $writer = [IO.StreamWriter]::new($control, $encoding, 4096, $true)
    $writer.AutoFlush = $true

    # Open the process handle first; only its live parent can acknowledge this private pipe.
    $challenge = [Guid]::NewGuid().ToString('N')
    $writer.WriteLine("challenge:$challenge")
    if ($reader.ReadLine() -cne "ack:$challenge") { throw 'Runner handshake was not acknowledged.' }
    if (-not [HarnessJob]::AssignProcessToJobObject($job, $runnerHandle)) {
        throw [ComponentModel.Win32Exception]::new()
    }
    $monitorInJob = $false
    if (-not [HarnessJob]::IsProcessInJob([IntPtr](-1), $job, [ref]$monitorInJob) -or $monitorInJob) {
        throw 'The lifetime monitor must remain outside the runner job.'
    }
    $writer.WriteLine('ready')
    while ($true) {
        try { $command = $reader.ReadLine() } catch { break }
        if ($null -eq $command) { break }
        try {
            $request = $command | ConvertFrom-Json
            if ($request.type -ceq 'restart') {
                # /restart and harness_restart: only the runner's own program, started again below once it has gone.
                $stderrProp = $request.PSObject.Properties['stderrLog']
                $stderrInvalid = $false
                if ($null -ne $stderrProp -and $null -ne $stderrProp.Value) {
                    if ($stderrProp.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($stderrProp.Value) -or
                        $stderrProp.Value -match '["\r\n]' -or -not [IO.Path]::IsPathRooted($stderrProp.Value)) {
                        $stderrInvalid = $true
                    }
                }
                if ($request.file -isnot [string] -or $request.file -ine $runnerPath -or $request.args -isnot [array] -or
                    @($request.args | Where-Object { $_ -isnot [string] -or $_ -match '"' }).Count -ne 0 -or
                    $request.cwd -isnot [string] -or -not [IO.Directory]::Exists($request.cwd) -or $stderrInvalid) {
                    throw 'Invalid restart handoff.'
                }
                $relaunch = $request
                try { $writer.WriteLine('restart-accepted') } catch { }
                break
            }
            if ($request.type -cne 'installer' -or $request.file -isnot [string] -or
                $request.args -isnot [array] -or $request.args.Count -ne 3 -or
                -not [IO.Path]::IsPathRooted($request.file) -or
                [IO.Path]::GetFileName($request.file) -notmatch '^Phasma-Harness-Setup-.+\.exe$' -or
                -not [IO.File]::Exists($request.file) -or
                ($request.args -join ' ') -cne '--updated /S --force-run') {
                throw 'Invalid installer handoff.'
            }
            $installer = $request
            try { $writer.WriteLine('installer-accepted') } catch { }
            break
        } catch {
            $message = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.Exception.Message))
            try { $writer.WriteLine("installer-error:$message") } catch { break }
        }
    }
    # Losing the control lease must not leave a detached background service running indefinitely.
    # A restarting runner first stops its bots (about 12 s at most), so it gets longer before it is ended.
    $wait = [HarnessJob]::WaitForSingleObject($runnerHandle, $(if ($null -ne $relaunch) { 30000 } else { 5000 }))
    if ($wait -eq 258) {
        if (-not [HarnessJob]::TerminateProcess($runnerHandle, 0)) { throw [ComponentModel.Win32Exception]::new() }
        $wait = [HarnessJob]::WaitForSingleObject($runnerHandle, 5000)
    }
    if ($wait -ne 0) {
        throw 'Runner process wait failed.'
    }
    if ($null -ne $installer -or $null -ne $relaunch) {
        if (-not [HarnessJob]::TerminateJobObject($job, 1)) { throw [ComponentModel.Win32Exception]::new() }
        $accounting = [HarnessJob+Accounting]::new()
        $accountingSize = [Runtime.InteropServices.Marshal]::SizeOf($accounting)
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        do {
            if (-not [HarnessJob]::QueryInformationJobObject($job, 1, [ref]$accounting, $accountingSize, [IntPtr]::Zero)) {
                throw [ComponentModel.Win32Exception]::new()
            }
            if ($accounting.ActiveProcesses -eq 0) { break }
            if ([DateTime]::UtcNow -ge $deadline) { throw 'Runner child cleanup was not confirmed; update was not launched.' }
            Start-Sleep -Milliseconds 50
        } while ($true)
    }
} catch {
    if ($null -ne $installer) { [IO.File]::WriteAllText($installer.file + '.launch-error.txt', $_.Exception.Message) }
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($runnerHandle -ne [IntPtr]::Zero) { [HarnessJob]::CloseHandle($runnerHandle) | Out-Null }
    if ($job -ne [IntPtr]::Zero) { [HarnessJob]::CloseHandle($job) | Out-Null }
    if ($null -ne $control) { $control.Dispose() }
}

# The runner starts again outside the old job (a process the runner started itself would die with that job).
if ($null -ne $relaunch) {
    try {
        $stderrProp = $relaunch.PSObject.Properties['stderrLog']
        $stderrLog = if ($null -ne $stderrProp) { $stderrProp.Value } else { $null }
        if ($stderrLog -is [string] -and -not [string]::IsNullOrWhiteSpace($stderrLog)) {
            try {
                $logDir = [IO.Path]::GetDirectoryName($stderrLog)
                if (-not [string]::IsNullOrWhiteSpace($logDir)) {
                    [IO.Directory]::CreateDirectory($logDir) | Out-Null
                }
            } catch {}
            try {
                if ([IO.File]::Exists($stderrLog) -and ([IO.FileInfo]::new($stderrLog)).Length -gt 1048576) {
                    for ($i = 2; $i -ge 1; $i--) {
                        $from = if ($i -eq 1) { $stderrLog } else { "$stderrLog.$($i - 1)" }
                        $to = "$stderrLog.$i"
                        try {
                            if ([IO.File]::Exists($from)) {
                                if ([IO.File]::Exists($to)) { [IO.File]::Delete($to) }
                                [IO.File]::Move($from, $to)
                            }
                        } catch {}
                    }
                }
            } catch {}
            $cmdParts = @($relaunch.file) + @($relaunch.args)
            $cmdLine = ($cmdParts | ForEach-Object { '"' + ($_ -replace '(\\+)$', '$1$1') + '"' }) -join ' '
            [HarnessJob]::StartWithStderr($relaunch.file, $cmdLine, $relaunch.cwd, $stderrLog)
        } else {
            $start = [Diagnostics.ProcessStartInfo]::new()
            $start.FileName = $relaunch.file
            $start.Arguments = (@($relaunch.args) | ForEach-Object { '"' + ($_ -replace '(\\+)$', '$1$1') + '"' }) -join ' '
            $start.WorkingDirectory = $relaunch.cwd
            $start.UseShellExecute = $true
            [Diagnostics.Process]::Start($start) | Out-Null
        }
    } catch {
        [Console]::Error.WriteLine($_.Exception.Message)
        exit 1
    }
}

# The verified update starts outside the old job, after its runner and child trees are gone.
if ($null -ne $installer) {
    try {
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.FileName = $installer.file
        $start.Arguments = $installer.args -join ' '
        $start.WorkingDirectory = [IO.Path]::GetDirectoryName($installer.file)
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        [Diagnostics.Process]::Start($start) | Out-Null
    } catch {
        [IO.File]::WriteAllText($installer.file + '.launch-error.txt', $_.Exception.Message)
        exit 1
    }
}
