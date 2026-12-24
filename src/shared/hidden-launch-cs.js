/**
 * hidden-launch-cs.js — 原生 Chrome「隐藏窗口预置图标后再显示」微型启动器的 C# 源码
 *
 * 背景：Chrome 首窗口若在创建时即可见，任务栏按钮会先按 Chrome 默认图标绘制，
 * 事后再发送 WM_SETICON 替换会出现「先闪一下 Chrome 图标再变应用图标」。
 *
 * 原理（确定性保证，无竞态）：
 *   1. 通过 CreateProcessW + STARTUPINFO.dwFlags = STARTF_USESHOWWINDOW 且 wShowWindow = SW_HIDE(0)
 *      启动 Chrome，使其首个主窗口创建出来就是隐藏状态（不显示、不生成任务栏按钮）；
 *   2. 轮询找到属于该浏览器 PID 且带 WS_THICKFRAME 的 Chrome_WidgetWin_1 主窗口，
 *      在窗口仍然隐藏时先发送 WM_SETICON（ICON_BIG / ICON_SMALL）设为应用图标；
 *   3. 图标设置完成后再调用 ShowWindow(SW_SHOWNORMAL) 显示窗口并置前——
 *      任务栏按钮第一次被创建时窗口图标已经是应用图标；
 *   4. 通过 WaitForSingleObject 等待浏览器主进程句柄退出后才退出启动器，
 *      使调用方（Node spawn 的 child）的 exit 事件与真实 Chrome 生命周期一致。
 *
 * 该源码保持纯 ASCII，首次运行由 chrome-icon.js 在 dataDir/runtime/ 编译缓存一次（使用系统自带 .NET Framework C# 编译器，零外部依赖）。
 */
'use strict';

function buildHiddenLauncherCSharp() {
  return [
    'using System;',
    'using System.Collections.Generic;',
    'using System.IO;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'using System.Threading;',
    '',
    'public static class MirageHiddenChromeLauncher {',
    '    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '    struct STARTUPINFO {',
    '        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;',
    '        public uint dwX; public uint dwY; public uint dwXSize; public uint dwYSize;',
    '        public uint dwXCountChars; public uint dwYCountChars; public uint dwFillAttribute; public uint dwFlags;',
    '        public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;',
    '        public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;',
    '    }',
    '    [StructLayout(LayoutKind.Sequential)]',
    '    struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public uint dwProcessId; public uint dwThreadId; }',
    '    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '    static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);',
    '    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr hObject);',
    '    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);',
    '    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);',
    '    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    '    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);',
    '    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);',
    '    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetWindowLong32(IntPtr hWnd, int nIndex);',
    '    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);',
    '    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr LoadImageW(IntPtr hInst, string lpszName, uint uType, int cxDesired, int cyDesired, uint fuLoad);',
    '    static long GetStyle(IntPtr h) { return Environment.Is64BitProcess ? GetWindowLongPtr64(h, -16).ToInt64() : GetWindowLong32(h, -16); }',
    '',
    '    const uint STARTF_USESHOWWINDOW = 0x00000001;',
    '    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;',
    '    const uint IMAGE_ICON = 1;',
    '    const uint LR_LOADFROMFILE = 0x10;',
    '    const uint WM_SETICON = 0x80;',
    '    const long WS_THICKFRAME = 0x00040000L;',
    '',
    '    static string QuoteArg(string a) {',
    '        if (string.IsNullOrEmpty(a)) return "\\"\\"";',
    '        bool needQuote = a.IndexOf(\' \') >= 0 || a.IndexOf(\'\\t\') >= 0 || a.IndexOf(\'"\') >= 0;',
    '        if (!needQuote) return a;',
    '        var sb = new StringBuilder("\\""); int bs = 0;',
    '        foreach (char c in a) {',
    '            if (c == \'\\\\\') bs++;',
    '            else if (c == \'"\') { sb.Append(\'\\\\\', bs * 2 + 1); sb.Append(\'"\'); bs = 0; }',
    '            else { sb.Append(\'\\\\\', bs); bs = 0; sb.Append(c); }',
    '        }',
    '        sb.Append(\'\\\\\', bs * 2); sb.Append(\'"\'); return sb.ToString();',
    '    }',
    '',
    '    static List<IntPtr> FindMainFrames(uint pid) {',
    '        var list = new List<IntPtr>();',
    '        EnumWindows((h, l) => {',
    '            uint wp; GetWindowThreadProcessId(h, out wp);',
    '            if (wp != pid) return true;',
    '            var cn = new StringBuilder(256); GetClassNameW(h, cn, 256);',
    '            if (cn.ToString() == "Chrome_WidgetWin_1" && (GetStyle(h) & WS_THICKFRAME) != 0) list.Add(h);',
    '            return true;',
    '        }, IntPtr.Zero);',
    '        return list;',
    '    }',
    '',
    '    public static void Main(string[] args) {',
    '        if (args == null || args.Length < 3) { Console.WriteLine("USAGE_FAIL"); Environment.Exit(1); }',
    '        Environment.Exit(Run(args[0], args[1], args[2]));',
    '    }',
    '',
    '    public static int Run(string chromePath, string iconPath, string argsFile) {',
    '        IntPtr hBig = LoadImageW(IntPtr.Zero, iconPath, IMAGE_ICON, 32, 32, LR_LOADFROMFILE);',
    '        IntPtr hSmall = LoadImageW(IntPtr.Zero, iconPath, IMAGE_ICON, 16, 16, LR_LOADFROMFILE);',
    '        var lines = File.ReadAllLines(argsFile, Encoding.UTF8);',
    '        var cmd = new StringBuilder(QuoteArg(chromePath));',
    '        foreach (var raw in lines) { var t = raw.TrimEnd(\'\\r\', \'\\n\'); if (t.Length > 0) cmd.Append(\' \').Append(QuoteArg(t)); }',
    '',
    '        STARTUPINFO si = new STARTUPINFO();',
    '        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));',
    '        si.dwFlags = STARTF_USESHOWWINDOW;',
    '        si.wShowWindow = 0;',
    '',
    '        PROCESS_INFORMATION pi;',
    '        bool ok = CreateProcessW(chromePath, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, Path.GetDirectoryName(chromePath), ref si, out pi);',
    '        if (!ok) { Console.WriteLine("CREATE_FAIL=" + Marshal.GetLastWin32Error()); try { Console.Out.Flush(); } catch (Exception) { } return 2; }',
    '        CloseHandle(pi.hThread);',
    '        Console.WriteLine("PID=" + pi.dwProcessId);',
    '        try { Console.Out.Flush(); } catch (Exception) { }',
    '',
    '        var shown = new HashSet<IntPtr>();',
    '        long deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 15000;',
    '        while (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() < deadline) {',
    '            var frames = FindMainFrames(pi.dwProcessId);',
    '            foreach (var h in frames) {',
    '                if (hBig != IntPtr.Zero) SendMessage(h, WM_SETICON, new IntPtr(1), hBig);',
    '                if (hSmall != IntPtr.Zero) SendMessage(h, WM_SETICON, new IntPtr(0), hSmall);',
    '                if (!IsWindowVisible(h)) { ShowWindow(h, 1); }',
    '                shown.Add(h);',
    '            }',
    '            if (shown.Count > 0) { Console.WriteLine("SHOWN_OK count=" + shown.Count); try { Console.Out.Flush(); } catch (Exception) { } break; }',
    '            Thread.Sleep(5);',
    '        }',
    '        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);',
    '        CloseHandle(pi.hProcess);',
    '        return 0;',
    '    }',
    '}',
    ''
  ].join('\n');
}

module.exports = { buildHiddenLauncherCSharp };
