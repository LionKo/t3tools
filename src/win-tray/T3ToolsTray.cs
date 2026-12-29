using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace T3ToolsTray
{
    internal static class NativeMethods
    {
        public const int DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 = 19;
        public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWA_BORDER_COLOR = 34;
        public const int DWMWCP_ROUND = 2;
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x1000;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiFlag);

        [DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr hwnd);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr hIcon);

        public const int SW_HIDE = 0;
        public const int SW_SHOW = 5;
        public const int SW_RESTORE = 9;
        public const uint WM_CLOSE = 0x0010;
        public const uint GW_OWNER = 4;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr LoadLibrary(string lpFileName);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
        public static extern IntPtr GetProcAddress(IntPtr hModule, string procName);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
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
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        public static void EnableHighDpi()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        public static void ApplyTitleBarTheme(IntPtr hwnd, bool dark)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                int val = dark ? 1 : 0;
                if (DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref val, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, ref val, sizeof(int));
                }
            }
            catch { }
        }

        public static bool ApplyWin11PopupChrome(IntPtr hwnd, bool dark, Color borderColor)
        {
            if (hwnd == IntPtr.Zero) return false;
            ApplyTitleBarTheme(hwnd, dark);
            bool rounded = false;
            try
            {
                int corner = DWMWCP_ROUND;
                rounded = DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int)) == 0;
            }
            catch { }
            try
            {
                int colorRef = borderColor.R | (borderColor.G << 8) | (borderColor.B << 16);
                DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, ref colorRef, sizeof(int));
            }
            catch { }
            return rounded;
        }

        public static bool IsSystemTrayDarkTheme()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", false))
                {
                    if (key != null)
                    {
                        object sysLight = key.GetValue("SystemUsesLightTheme");
                        if (sysLight != null) return Convert.ToInt32(sysLight) == 0;
                        object appLight = key.GetValue("AppsUseLightTheme");
                        if (appLight != null) return Convert.ToInt32(appLight) == 0;
                    }
                }
            }
            catch { }
            return true;
        }

        public static float GetWindowScale(IntPtr hwnd)
        {
            try
            {
                if (hwnd != IntPtr.Zero)
                {
                    uint dpi = GetDpiForWindow(hwnd);
                    if (dpi >= 96) return dpi / 96f;
                }
            }
            catch { }
            return 1f;
        }
    }

    // Minimal zero-dependency WebView2 COM bridge calling system EmbeddedBrowserWebView.dll directly
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("4E8A3389-C9D8-4BD2-B6B5-124FEE6CC14D")]
    internal interface ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
    {
        [PreserveSig]
        int Invoke(int errorCode, IntPtr createdEnvironment);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("6C4819F3-C9B7-4260-8127-C9F5BDE7F68C")]
    internal interface ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
    {
        [PreserveSig]
        int Invoke(int errorCode, IntPtr createdController);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("57213F19-00E6-49FA-8E07-898EA01ECBD2")]
    internal interface ICoreWebView2WebMessageReceivedEventHandler
    {
        [PreserveSig]
        int Invoke(IntPtr sender, IntPtr args);
    }

    internal sealed class WebView2Host : IDisposable
    {
        private static readonly Guid IID_ICoreWebView2Controller2 = new Guid("C979903E-D4CA-4228-92EB-47EE3FA96EAB");
        private static readonly Guid IID_ICoreWebView2_19 = new Guid("6921F954-79B0-437F-A997-C85811897C68");

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CreateEnvInternalFn(
            [MarshalAs(UnmanagedType.Bool)] bool checkRunning,
            int runtimeType,
            [MarshalAs(UnmanagedType.LPWStr)] string userDataFolder,
            IntPtr envOptions,
            [MarshalAs(UnmanagedType.Interface)] ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler handler);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int EnvCreateControllerFn(IntPtr env, IntPtr parentWindow, IntPtr handler);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CtrlPutIsVisibleFn(IntPtr ctrl, [MarshalAs(UnmanagedType.Bool)] bool isVisible);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CtrlPutBounds64Fn(IntPtr ctrl, ref NativeMethods.RECT bounds);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CtrlPutBounds32Fn(IntPtr ctrl, NativeMethods.RECT bounds);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CtrlPutParentWindowFn(IntPtr ctrl, IntPtr parentWindow);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CtrlNotifyPosChangedFn(IntPtr ctrl);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CtrlCloseFn(IntPtr ctrl);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CtrlGetCoreWebView2Fn(IntPtr ctrl, out IntPtr webview);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int Ctrl2PutDefaultBgFn(IntPtr ctrl2, uint colorRgba);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int WvNavigateFn(IntPtr wv, [MarshalAs(UnmanagedType.LPWStr)] string uri);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int WvPostWebMessageAsJsonFn(IntPtr wv, [MarshalAs(UnmanagedType.LPWStr)] string json);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int WvAddWebMessageReceivedFn(IntPtr wv, IntPtr handler, out long token);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int Wv19PutMemoryTargetFn(IntPtr wv19, int level);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int ArgsTryGetStringFn(IntPtr args, out IntPtr value);

        [ComVisible(true)]
        private sealed class EnvCompletedHandler : ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
        {
            private readonly WebView2Host _owner;
            public EnvCompletedHandler(WebView2Host owner) { _owner = owner; }
            public int Invoke(int errorCode, IntPtr createdEnvironment)
            {
                _owner.OnEnvironmentCreated(errorCode, createdEnvironment);
                return 0;
            }
        }

        [ComVisible(true)]
        private sealed class CtrlCompletedHandler : ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
        {
            private readonly WebView2Host _owner;
            public CtrlCompletedHandler(WebView2Host owner) { _owner = owner; }
            public int Invoke(int errorCode, IntPtr createdController)
            {
                _owner.OnControllerCreated(errorCode, createdController);
                return 0;
            }
        }

        [ComVisible(true)]
        private sealed class WebMessageHandler : ICoreWebView2WebMessageReceivedEventHandler
        {
            private readonly WebView2Host _owner;
            public WebMessageHandler(WebView2Host owner) { _owner = owner; }
            public int Invoke(IntPtr sender, IntPtr args)
            {
                _owner.OnWebMessageReceived(args);
                return 0;
            }
        }

        private readonly Control _hostControl;
        private readonly string _userDataDir;
        private readonly Action<string> _onMessage;
        private readonly Action _onReady;
        private readonly Action<string> _onError;

        private EnvCompletedHandler _envHandler;
        private CtrlCompletedHandler _ctrlHandler;
        private WebMessageHandler _msgHandler;

        private IntPtr _dllHandle;
        private IntPtr _envPtr;
        private IntPtr _ctrlPtr;
        private IntPtr _wvPtr;
        private IntPtr _attachedParentHwnd;
        private string _pendingUrl;
        private Color _bgColor = Color.FromArgb(255, 11, 12, 15);
        private bool _visible = true;
        private bool _disposed;

        public bool IsReady { get { return _wvPtr != IntPtr.Zero && _ctrlPtr != IntPtr.Zero; } }

        public WebView2Host(Control hostControl, string userDataDir, Action<string> onMessage, Action onReady, Action<string> onError)
        {
            _hostControl = hostControl;
            _userDataDir = userDataDir;
            _onMessage = onMessage;
            _onReady = onReady;
            _onError = onError;
        }

        public void Initialize(string initialUrl, bool initiallyVisible)
        {
            _pendingUrl = initialUrl;
            _visible = initiallyVisible;

            string dllPath = FindEmbeddedBrowserWebViewDll();
            if (string.IsNullOrEmpty(dllPath))
            {
                NotifyError("未检测到 Microsoft Edge WebView2 运行时");
                return;
            }

            try
            {
                Directory.CreateDirectory(_userDataDir);
                _dllHandle = NativeMethods.LoadLibrary(dllPath);
                if (_dllHandle == IntPtr.Zero)
                {
                    NotifyError("加载 Edge WebView2 组件失败 (Win32 " + Marshal.GetLastWin32Error() + ")");
                    return;
                }
                IntPtr proc = NativeMethods.GetProcAddress(_dllHandle, "CreateWebViewEnvironmentWithOptionsInternal");
                if (proc == IntPtr.Zero)
                {
                    NotifyError("未找到 WebView2 入口函数");
                    return;
                }
                var createEnv = (CreateEnvInternalFn)Marshal.GetDelegateForFunctionPointer(proc, typeof(CreateEnvInternalFn));
                _envHandler = new EnvCompletedHandler(this);
                int hr = createEnv(true, 0, _userDataDir, IntPtr.Zero, _envHandler);
                if (hr < 0)
                {
                    NotifyError(string.Format("初始化 WebView2 环境失败 (0x{0:X8})", hr));
                }
            }
            catch (Exception ex)
            {
                NotifyError("初始化 WebView2 异常: " + ex.Message);
            }
        }

        private void OnEnvironmentCreated(int errorCode, IntPtr createdEnvironment)
        {
            if (_disposed) return;
            if (errorCode < 0 || createdEnvironment == IntPtr.Zero)
            {
                NotifyError(string.Format("创建 WebView2 环境失败 (0x{0:X8})", errorCode));
                return;
            }

            try
            {
                _envPtr = createdEnvironment;
                Marshal.AddRef(_envPtr);

                _ctrlHandler = new CtrlCompletedHandler(this);
                IntPtr ctrlHandlerPtr = Marshal.GetComInterfaceForObject(_ctrlHandler, typeof(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler));
                try
                {
                    var createCtrl = GetVtblDelegate<EnvCreateControllerFn>(_envPtr, 3);
                    int hr = createCtrl(_envPtr, _hostControl.Handle, ctrlHandlerPtr);
                    if (hr < 0)
                    {
                        NotifyError(string.Format("创建 WebView2 控制器失败 (0x{0:X8})", hr));
                    }
                }
                finally
                {
                    Marshal.Release(ctrlHandlerPtr);
                }
            }
            catch (Exception ex)
            {
                NotifyError("创建 WebView2 控制器异常: " + ex.Message);
            }
        }

        private void OnControllerCreated(int errorCode, IntPtr createdController)
        {
            if (_disposed) return;
            if (errorCode < 0 || createdController == IntPtr.Zero)
            {
                NotifyError(string.Format("初始化 WebView2 视图失败 (0x{0:X8})", errorCode));
                return;
            }

            try
            {
                _ctrlPtr = createdController;
                Marshal.AddRef(_ctrlPtr);
                _attachedParentHwnd = _hostControl.Handle;

                var getWv = GetVtblDelegate<CtrlGetCoreWebView2Fn>(_ctrlPtr, 25);
                IntPtr wvPtr;
                int hr = getWv(_ctrlPtr, out wvPtr);
                if (hr < 0 || wvPtr == IntPtr.Zero)
                {
                    NotifyError(string.Format("获取 CoreWebView2 失败 (0x{0:X8})", hr));
                    return;
                }
                _wvPtr = wvPtr;

                SetBackgroundColor(_bgColor);
                UpdateBounds();
                bool wantVisible = _visible;
                SetVisible(wantVisible);
                if (!wantVisible) SetMemoryLow(true);

                _msgHandler = new WebMessageHandler(this);
                IntPtr msgHandlerPtr = Marshal.GetComInterfaceForObject(_msgHandler, typeof(ICoreWebView2WebMessageReceivedEventHandler));
                try
                {
                    var addMsg = GetVtblDelegate<WvAddWebMessageReceivedFn>(_wvPtr, 34);
                    long token;
                    addMsg(_wvPtr, msgHandlerPtr, out token);
                }
                finally
                {
                    Marshal.Release(msgHandlerPtr);
                }

                if (!string.IsNullOrEmpty(_pendingUrl))
                {
                    Navigate(_pendingUrl);
                }
                if (_onReady != null) _onReady();
            }
            catch (Exception ex)
            {
                NotifyError("配置 WebView2 异常: " + ex.Message);
            }
        }

        private void OnWebMessageReceived(IntPtr argsPtr)
        {
            if (_disposed || argsPtr == IntPtr.Zero) return;
            try
            {
                var getSource = GetVtblDelegate<ArgsTryGetStringFn>(argsPtr, 3);
                IntPtr source;
                if (getSource(argsPtr, out source) != 0 || source == IntPtr.Zero) return;
                string sourceUrl;
                try { sourceUrl = Marshal.PtrToStringUni(source); }
                finally { Marshal.FreeCoTaskMem(source); }
                if (!IsDashboardSource(sourceUrl, _pendingUrl)) return;

                var tryGetStr = GetVtblDelegate<ArgsTryGetStringFn>(argsPtr, 5);
                IntPtr strPtr;
                int hr = tryGetStr(argsPtr, out strPtr);
                if (hr == 0 && strPtr != IntPtr.Zero)
                {
                    string msg;
                    try { msg = Marshal.PtrToStringUni(strPtr); }
                    finally { Marshal.FreeCoTaskMem(strPtr); }
                    if (!string.IsNullOrEmpty(msg) && _onMessage != null)
                    {
                        _onMessage(msg);
                    }
                }
            }
            catch { }
        }

        internal static bool IsDashboardSource(string source, string dashboard)
        {
            Uri page, expected;
            return Uri.TryCreate(source, UriKind.Absolute, out page) &&
                Uri.TryCreate(dashboard, UriKind.Absolute, out expected) &&
                page.Scheme == Uri.UriSchemeHttp && page.Host == "127.0.0.1" &&
                expected.Scheme == page.Scheme && expected.Authority == page.Authority &&
                page.UserInfo.Length == 0 && page.AbsolutePath == "/";
        }

        public void Navigate(string url)
        {
            _pendingUrl = url;
            if (_wvPtr == IntPtr.Zero || string.IsNullOrEmpty(url)) return;
            try
            {
                var nav = GetVtblDelegate<WvNavigateFn>(_wvPtr, 5);
                nav(_wvPtr, url);
            }
            catch { }
        }

        public void PostJson(string json)
        {
            if (_wvPtr == IntPtr.Zero || string.IsNullOrEmpty(json)) return;
            try
            {
                var post = GetVtblDelegate<WvPostWebMessageAsJsonFn>(_wvPtr, 32);
                post(_wvPtr, json);
            }
            catch { }
        }

        public void UpdateBounds()
        {
            if (_ctrlPtr == IntPtr.Zero || _hostControl.IsDisposed || !_hostControl.IsHandleCreated) return;
            try
            {
                IntPtr curHwnd = _hostControl.Handle;
                if (curHwnd != IntPtr.Zero && curHwnd != _attachedParentHwnd)
                {
                    var putParent = GetVtblDelegate<CtrlPutParentWindowFn>(_ctrlPtr, 22);
                    putParent(_ctrlPtr, curHwnd);
                    _attachedParentHwnd = curHwnd;
                }
                int w = _hostControl.ClientSize.Width;
                int h = _hostControl.ClientSize.Height;
                if (w <= 0 || h <= 0) return;
                var rect = new NativeMethods.RECT
                {
                    Left = 0,
                    Top = 0,
                    Right = w,
                    Bottom = h
                };
                if (IntPtr.Size == 8)
                {
                    var putBounds = GetVtblDelegate<CtrlPutBounds64Fn>(_ctrlPtr, 6);
                    putBounds(_ctrlPtr, ref rect);
                }
                else
                {
                    var putBounds = GetVtblDelegate<CtrlPutBounds32Fn>(_ctrlPtr, 6);
                    putBounds(_ctrlPtr, rect);
                }
                var notifyPos = GetVtblDelegate<CtrlNotifyPosChangedFn>(_ctrlPtr, 23);
                notifyPos(_ctrlPtr);
            }
            catch { }
        }

        public void SetVisible(bool visible)
        {
            _visible = visible;
            if (_ctrlPtr == IntPtr.Zero) return;
            try
            {
                var putVis = GetVtblDelegate<CtrlPutIsVisibleFn>(_ctrlPtr, 4);
                putVis(_ctrlPtr, visible);
            }
            catch { }
        }

        public void SetBackgroundColor(Color color)
        {
            _bgColor = color;
            if (_ctrlPtr == IntPtr.Zero) return;
            IntPtr ctrl2Ptr = IntPtr.Zero;
            try
            {
                Guid iid = IID_ICoreWebView2Controller2;
                if (Marshal.QueryInterface(_ctrlPtr, ref iid, out ctrl2Ptr) == 0 && ctrl2Ptr != IntPtr.Zero)
                {
                    uint rgba = (uint)color.A | ((uint)color.R << 8) | ((uint)color.G << 16) | ((uint)color.B << 24);
                    var putBg = GetVtblDelegate<Ctrl2PutDefaultBgFn>(ctrl2Ptr, 27);
                    putBg(ctrl2Ptr, rgba);
                }
            }
            catch { }
            finally
            {
                if (ctrl2Ptr != IntPtr.Zero) Marshal.Release(ctrl2Ptr);
            }
        }

        // Mirrors Magpie's lowWhileHidden optimization: drops hidden WebView2 working set dramatically
        public void SetMemoryLow(bool low)
        {
            if (_wvPtr == IntPtr.Zero) return;
            IntPtr wv19Ptr = IntPtr.Zero;
            try
            {
                Guid iid = IID_ICoreWebView2_19;
                if (Marshal.QueryInterface(_wvPtr, ref iid, out wv19Ptr) == 0 && wv19Ptr != IntPtr.Zero)
                {
                    var putMem = GetVtblDelegate<Wv19PutMemoryTargetFn>(wv19Ptr, 120);
                    putMem(wv19Ptr, low ? 1 : 0);
                }
            }
            catch { }
            finally
            {
                if (wv19Ptr != IntPtr.Zero) Marshal.Release(wv19Ptr);
            }
        }

        private void NotifyError(string msg)
        {
            if (_onError != null) _onError(msg);
        }

        private static T GetVtblDelegate<T>(IntPtr comPtr, int slot) where T : class
        {
            IntPtr vtbl = Marshal.ReadIntPtr(comPtr);
            IntPtr fnPtr = Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size);
            return Marshal.GetDelegateForFunctionPointer(fnPtr, typeof(T)) as T;
        }

        private static string FindEmbeddedBrowserWebViewDll()
        {
            string arch = IntPtr.Size == 8 ? "x64" : "x86";
            string rel = Path.Combine("EBWebView", arch, "EmbeddedBrowserWebView.dll");

            // 1. Check standard EdgeWebView2 Runtime install directories (newest version first)
            string[] roots = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\EdgeWebView\Application"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\EdgeWebView\Application"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\EdgeWebView\Application")
            };

            string bestPath = null;
            Version bestVer = null;

            foreach (string root in roots)
            {
                if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
                try
                {
                    foreach (string dir in Directory.GetDirectories(root))
                    {
                        string candidate = Path.Combine(dir, rel);
                        if (!File.Exists(candidate)) continue;
                        string folderName = Path.GetFileName(dir);
                        Version v;
                        if (Version.TryParse(folderName, out v))
                        {
                            if (bestVer == null || v > bestVer)
                            {
                                bestVer = v;
                                bestPath = candidate;
                            }
                        }
                        else if (bestPath == null)
                        {
                            bestPath = candidate;
                        }
                    }
                }
                catch { }
            }

            return bestPath;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                if (_ctrlPtr != IntPtr.Zero)
                {
                    var close = GetVtblDelegate<CtrlCloseFn>(_ctrlPtr, 24);
                    close(_ctrlPtr);
                }
            }
            catch { }
            if (_wvPtr != IntPtr.Zero) { Marshal.Release(_wvPtr); _wvPtr = IntPtr.Zero; }
            if (_ctrlPtr != IntPtr.Zero) { Marshal.Release(_ctrlPtr); _ctrlPtr = IntPtr.Zero; }
            if (_envPtr != IntPtr.Zero) { Marshal.Release(_envPtr); _envPtr = IntPtr.Zero; }
        }
    }

    internal static class TrayLog
    {
        private static readonly object Gate = new object();
        private static readonly string DirectoryPath = Environment.GetEnvironmentVariable("T3TOOLS_DIR") ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".t3tools");

        public static void Append(string path, string line)
        {
            lock (Gate)
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    File.AppendAllText(path, line + Environment.NewLine, Encoding.UTF8);
                }
                catch (Exception ex) { Trace.TraceError(ex.ToString()); }
            }
        }

        public static void Event(string message, bool error = false)
        {
            string line = "[" + DateTime.UtcNow.ToString("o") + "] [tray] " + message;
            Append(Path.Combine(DirectoryPath, "daemon.out.log"), line);
            if (error) Append(Path.Combine(DirectoryPath, "daemon.err.log"), line);
        }
    }

    internal sealed class ChildProcessJob : IDisposable
    {
        private IntPtr _handle;

        public ChildProcessJob()
        {
            _handle = NativeMethods.CreateJobObject(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero)
            {
                TrayLog.Event("CreateJobObject failed win32=" + Marshal.GetLastWin32Error(), true);
                return;
            }

            var info = new NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = NativeMethods.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
                NativeMethods.JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK; // Only the explicitly assigned daemon belongs to the tray.
            int length = Marshal.SizeOf(typeof(NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                if (!NativeMethods.SetInformationJobObject(_handle, NativeMethods.JobObjectExtendedLimitInformation, ptr, (uint)length))
                    TrayLog.Event("SetInformationJobObject failed win32=" + Marshal.GetLastWin32Error(), true);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public void AddProcess(Process process)
        {
            if (_handle == IntPtr.Zero || process == null) return;
            try
            {
                if (!NativeMethods.AssignProcessToJobObject(_handle, process.Handle))
                    TrayLog.Event("AssignProcessToJobObject failed win32=" + Marshal.GetLastWin32Error(), true);
            }
            catch (Exception ex) { TrayLog.Event(ex.ToString(), true); }
        }

        public void Dispose()
        {
            if (_handle != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(_handle);
                _handle = IntPtr.Zero;
            }
        }
    }

    internal enum TrayBadgeState
    {
        Starting,
        Waiting,
        Attached,
        NeedsRestart,
        Paused
    }

    internal static class TrayIconFactory
    {
        // Matches T3Tools project palette (--pt-card #14161b, --pt-bg #0b0c0f, --pt-accent #6366f1)
        public static Icon CreateStatusIcon(TrayBadgeState state, int size)
        {
            using (var bmp = new Bitmap(size, size))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
                g.Clear(Color.Transparent);

                float pad = Math.Max(1f, size * 0.06f);
                float radius = Math.Max(3f, size * 0.24f);
                var rect = new RectangleF(pad, pad, size - pad * 2f - 1f, size - pad * 2f - 1f);

                using (var path = CreateRoundedRect(rect, radius))
                using (var bg = new LinearGradientBrush(rect, Color.FromArgb(27, 30, 37), Color.FromArgb(11, 12, 15), 45f))
                using (var borderPen = new Pen(Color.FromArgb(99, 102, 241), Math.Max(1f, size * 0.06f)))
                {
                    g.FillPath(bg, path);
                    g.DrawPath(borderPen, path);
                }

                float fontSize = size * 0.42f;
                using (var font = new Font("Segoe UI", fontSize, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var textBrush = new SolidBrush(Color.FromArgb(243, 244, 246)))
                using (var sf = new StringFormat())
                {
                    sf.Alignment = StringAlignment.Center;
                    sf.LineAlignment = StringAlignment.Center;
                    var textRect = new RectangleF(0f, size * 0.02f, size, size * 0.92f);
                    g.DrawString("T3", font, textBrush, textRect, sf);
                }

                Color dotColor;
                switch (state)
                {
                    case TrayBadgeState.Attached:
                        dotColor = Color.FromArgb(34, 197, 94);   // --pt-success
                        break;
                    case TrayBadgeState.NeedsRestart:
                        dotColor = Color.FromArgb(245, 158, 11);  // --pt-warning
                        break;
                    case TrayBadgeState.Waiting:
                        dotColor = Color.FromArgb(99, 102, 241);  // --pt-accent
                        break;
                    default:
                        dotColor = Color.FromArgb(156, 163, 175); // --pt-muted
                        break;
                }

                float dotSize = Math.Max(5f, size * 0.34f);
                float dotX = size - dotSize - 1f;
                float dotY = size - dotSize - 1f;
                using (var ringBrush = new SolidBrush(Color.FromArgb(11, 12, 15)))
                using (var dotBrush = new SolidBrush(dotColor))
                {
                    g.FillEllipse(ringBrush, dotX - 1.2f, dotY - 1.2f, dotSize + 2.4f, dotSize + 2.4f);
                    g.FillEllipse(dotBrush, dotX, dotY, dotSize, dotSize);
                }

                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (var temp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)temp.Clone();
                    }
                }
                finally
                {
                    NativeMethods.DestroyIcon(hIcon);
                }
            }
        }

        private static GraphicsPath CreateRoundedRect(RectangleF bounds, float radius)
        {
            float d = radius * 2f;
            var path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    internal sealed class FluentTrayMenuEntry
    {
        public bool IsSeparator;
        public bool IsHeader;
        public string Text;
        public string Subtitle;
        public Color StatusDotColor;
        public string Glyph;
        public bool IsAccentWarning;
        public bool IsDestructive;
        public Action OnClick;

        public static FluentTrayMenuEntry Separator()
        {
            return new FluentTrayMenuEntry { IsSeparator = true };
        }

        public static FluentTrayMenuEntry Header(string text, string subtitle = null, Color statusDotColor = default(Color))
        {
            return new FluentTrayMenuEntry
            {
                IsHeader = true,
                Text = text,
                Subtitle = subtitle,
                StatusDotColor = statusDotColor
            };
        }

        public static FluentTrayMenuEntry Item(string text, string glyph, Action onClick, bool isAccentWarning = false, bool isDestructive = false)
        {
            return new FluentTrayMenuEntry
            {
                IsSeparator = false,
                IsHeader = false,
                Text = text,
                Glyph = glyph,
                IsAccentWarning = isAccentWarning,
                IsDestructive = isDestructive,
                OnClick = onClick
            };
        }
    }

    // Minimalist Windows 11 Fluent MenuFlyout for system tray
    internal sealed class FluentTrayMenuForm : Form
    {
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int CS_DROPSHADOW = 0x00020000;

        private readonly List<FluentTrayMenuEntry> _entries;
        private readonly List<Rectangle> _entryRects = new List<Rectangle>();
        private readonly bool _isDark;
        private readonly Color _bgColor;
        private readonly Color _borderColor;
        private readonly Color _textColor;
        private readonly Color _headerTitleColor;
        private readonly Color _mutedTextColor;
        private readonly Color _iconColor;
        private readonly Color _warnColor;
        private readonly Color _hoverColor;
        private readonly Color _pressedColor;
        private readonly Color _dangerHoverColor;
        private readonly Color _dangerPressedColor;
        private readonly Color _dangerTextColor;
        private readonly Color _sepColor;

        private Font _textFont;
        private Font _headerFont;
        private Font _headerSubFont;
        private Font _iconFont;

        private bool _hasWin11RoundedChrome;
        private float _scale = 1f;
        private float _fontScale = -1f;
        private int _hoverIndex = -1;
        private int _pressedIndex = -1;
        private bool _closing;

        public FluentTrayMenuForm(List<FluentTrayMenuEntry> entries, bool isDark)
        {
            _entries = entries ?? new List<FluentTrayMenuEntry>();
            _isDark = isDark;

            if (_isDark)
            {
                _bgColor = Color.FromArgb(34, 35, 39);
                _borderColor = Color.FromArgb(58, 60, 68);
                _textColor = Color.FromArgb(242, 243, 245);
                _headerTitleColor = Color.FromArgb(228, 230, 236);
                _mutedTextColor = Color.FromArgb(136, 140, 152);
                _iconColor = Color.FromArgb(192, 196, 206);
                _warnColor = Color.FromArgb(245, 158, 11);
                _hoverColor = Color.FromArgb(52, 54, 61);
                _pressedColor = Color.FromArgb(45, 47, 53);
                _dangerHoverColor = Color.FromArgb(68, 36, 40);
                _dangerPressedColor = Color.FromArgb(58, 30, 34);
                _dangerTextColor = Color.FromArgb(248, 138, 138);
                _sepColor = Color.FromArgb(56, 58, 66);
            }
            else
            {
                _bgColor = Color.FromArgb(250, 250, 252);
                _borderColor = Color.FromArgb(216, 219, 226);
                _textColor = Color.FromArgb(24, 25, 29);
                _headerTitleColor = Color.FromArgb(36, 38, 44);
                _mutedTextColor = Color.FromArgb(116, 120, 132);
                _iconColor = Color.FromArgb(88, 92, 104);
                _warnColor = Color.FromArgb(217, 119, 6);
                _hoverColor = Color.FromArgb(236, 238, 244);
                _pressedColor = Color.FromArgb(227, 230, 237);
                _dangerHoverColor = Color.FromArgb(254, 235, 235);
                _dangerPressedColor = Color.FromArgb(252, 224, 224);
                _dangerTextColor = Color.FromArgb(204, 46, 46);
                _sepColor = Color.FromArgb(224, 227, 234);
            }

            this.FormBorderStyle = FormBorderStyle.None;
            this.ShowInTaskbar = false;
            this.TopMost = true;
            this.StartPosition = FormStartPosition.Manual;
            this.BackColor = _bgColor;
            this.Opacity = 0.97;
            this.KeyPreview = true;
            this.SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw,
                true
            );

            EnsureFontsForScale(1f);
        }

        private void EnsureFontsForScale(float scale)
        {
            if (scale < 0.75f) scale = 1f;
            if (Math.Abs(scale - _fontScale) < 0.01f && _textFont != null) return;
            _fontScale = scale;

            if (_textFont != null) _textFont.Dispose();
            if (_headerFont != null) _headerFont.Dispose();
            if (_headerSubFont != null) _headerSubFont.Dispose();
            if (_iconFont != null) _iconFont.Dispose();

            // Pixel-based sizing tied to the target monitor's exact DPI:
            // crisp 12px at 100% DPI and compact, refined proportions on 125%-200% screens.
            float textPx = Math.Max(12f, (float)Math.Round(10f * scale));
            float headerPx = Math.Max(11.5f, (float)Math.Round(10f * scale));
            float headerSubPx = Math.Max(10.5f, (float)Math.Round(9f * scale));
            float iconPx = Math.Max(12f, (float)Math.Round(10.5f * scale));

            _textFont = new Font("Microsoft YaHei UI", textPx, FontStyle.Regular, GraphicsUnit.Pixel);
            _headerFont = CreateHeaderTitleFont(headerPx);
            _headerSubFont = new Font("Segoe UI", headerSubPx, FontStyle.Regular, GraphicsUnit.Pixel);
            _iconFont = CreateFluentIconFont(iconPx);
        }

        private static Font CreateHeaderTitleFont(float sizePx)
        {
            try
            {
                using (var fc = new InstalledFontCollection())
                {
                    for (int i = 0; i < fc.Families.Length; i++)
                    {
                        if (string.Equals(fc.Families[i].Name, "Segoe UI Semibold", StringComparison.OrdinalIgnoreCase))
                        {
                            return new Font("Segoe UI Semibold", sizePx, FontStyle.Regular, GraphicsUnit.Pixel);
                        }
                    }
                }
            }
            catch { }
            return new Font("Segoe UI", sizePx, FontStyle.Bold, GraphicsUnit.Pixel);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= WS_EX_TOOLWINDOW;
                if (Environment.OSVersion.Version.Build < 22000)
                {
                    cp.ClassStyle |= CS_DROPSHADOW;
                }
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            _hasWin11RoundedChrome = NativeMethods.ApplyWin11PopupChrome(this.Handle, _isDark, _borderColor);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_textFont != null) _textFont.Dispose();
                if (_headerFont != null) _headerFont.Dispose();
                if (_headerSubFont != null) _headerSubFont.Dispose();
                if (_iconFont != null) _iconFont.Dispose();
            }
            base.Dispose(disposing);
        }

        private static Font CreateFluentIconFont(float sizePx)
        {
            try
            {
                using (var fc = new InstalledFontCollection())
                {
                    bool hasFluent = false;
                    bool hasMdl2 = false;
                    for (int i = 0; i < fc.Families.Length; i++)
                    {
                        string n = fc.Families[i].Name;
                        if (string.Equals(n, "Segoe Fluent Icons", StringComparison.OrdinalIgnoreCase)) hasFluent = true;
                        else if (string.Equals(n, "Segoe MDL2 Assets", StringComparison.OrdinalIgnoreCase)) hasMdl2 = true;
                    }
                    if (hasFluent) return new Font("Segoe Fluent Icons", sizePx, FontStyle.Regular, GraphicsUnit.Pixel);
                    if (hasMdl2) return new Font("Segoe MDL2 Assets", sizePx, FontStyle.Regular, GraphicsUnit.Pixel);
                }
            }
            catch { }
            return null;
        }

        private int S(float logicalPx)
        {
            return Math.Max(1, (int)Math.Round(logicalPx * _scale));
        }

        private static int Clamp(int value, int min, int max)
        {
            if (max < min) return min;
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }

        public void ShowAtCursor(Point anchor)
        {
            // Place on the target monitor before querying per-monitor DPI
            this.Location = anchor;
            CreateHandle();
            _scale = NativeMethods.GetWindowScale(this.Handle);
            if (_scale <= 0.1f)
            {
                using (Graphics g = CreateGraphics()) { _scale = g.DpiX / 96f; }
            }
            EnsureFontsForScale(_scale);

            Size menuSize = ComputeLayout();
            this.ClientSize = menuSize;

            Screen scr = Screen.FromPoint(anchor);
            Rectangle wa = scr.WorkingArea;
            int edgeGap = S(12);
            int cursorGap = S(12);

            int x;
            int y;

            if (anchor.Y >= wa.Bottom)
            {
                // Bottom taskbar: float cleanly above the taskbar like native Win11 flyouts
                x = anchor.X - (menuSize.Width / 2);
                y = wa.Bottom - menuSize.Height - edgeGap;
            }
            else if (anchor.Y <= wa.Top)
            {
                // Top taskbar
                x = anchor.X - (menuSize.Width / 2);
                y = wa.Top + edgeGap;
            }
            else if (anchor.X <= wa.Left)
            {
                // Left taskbar
                x = wa.Left + edgeGap;
                y = anchor.Y - (menuSize.Height / 2);
            }
            else if (anchor.X >= wa.Right)
            {
                // Right taskbar
                x = wa.Right - menuSize.Width - edgeGap;
                y = anchor.Y - (menuSize.Height / 2);
            }
            else
            {
                // Inside working area (e.g., Windows 11 hidden tray overflow flyout):
                // open above the cursor and never sink into the taskbar.
                x = anchor.X - (menuSize.Width / 2);
                y = anchor.Y - menuSize.Height - cursorGap;
                if (y < wa.Top + edgeGap)
                {
                    y = anchor.Y + cursorGap;
                }
            }

            x = Clamp(x, wa.Left + edgeGap, wa.Right - menuSize.Width - edgeGap);
            y = Clamp(y, wa.Top + edgeGap, wa.Bottom - menuSize.Height - edgeGap);

            this.Location = new Point(x, y);
            this.Show();
            NativeMethods.SetForegroundWindow(this.Handle);
            this.Activate();
        }

        private Size ComputeLayout()
        {
            _entryRects.Clear();
            int padX = S(5);
            int padY = S(5);
            int itemH = S(26);
            int headerH = S(23);
            int itemGap = S(2);
            int sepH = S(9);
            int leftInset = S(8);
            int iconW = S(15);
            int iconTextGap = S(8);
            int rightInset = S(14);
            int minWidth = S(158);

            int maxContentW = minWidth;
            using (Graphics g = CreateGraphics())
            {
                for (int i = 0; i < _entries.Count; i++)
                {
                    var entry = _entries[i];
                    if (entry.IsSeparator) continue;

                    if (entry.IsHeader)
                    {
                        Size titleSz = TextRenderer.MeasureText(
                            g,
                            entry.Text ?? "",
                            _headerFont,
                            new Size(int.MaxValue, int.MaxValue),
                            TextFormatFlags.NoPadding | TextFormatFlags.SingleLine
                        );
                        int leadingBlock = entry.StatusDotColor.IsEmpty ? 0 : (iconW + iconTextGap);
                        int subBlock = 0;
                        if (!string.IsNullOrEmpty(entry.Subtitle))
                        {
                            Size subSz = TextRenderer.MeasureText(
                                g,
                                entry.Subtitle,
                                _headerSubFont,
                                new Size(int.MaxValue, int.MaxValue),
                                TextFormatFlags.NoPadding | TextFormatFlags.SingleLine
                            );
                            subBlock = S(16) + subSz.Width;
                        }
                        int hdrW = padX * 2 + leftInset + leadingBlock + titleSz.Width + subBlock + leftInset;
                        if (hdrW > maxContentW) maxContentW = hdrW;
                    }
                    else
                    {
                        Size textSz = TextRenderer.MeasureText(
                            g,
                            entry.Text ?? "",
                            _textFont,
                            new Size(int.MaxValue, int.MaxValue),
                            TextFormatFlags.NoPadding | TextFormatFlags.SingleLine
                        );
                        int rowW = padX * 2 + leftInset + iconW + iconTextGap + textSz.Width + rightInset;
                        if (rowW > maxContentW) maxContentW = rowW;
                    }
                }
            }

            int y = padY;
            for (int i = 0; i < _entries.Count; i++)
            {
                var entry = _entries[i];
                if (entry.IsSeparator)
                {
                    _entryRects.Add(new Rectangle(0, y, maxContentW, sepH));
                    y += sepH;
                }
                else if (entry.IsHeader)
                {
                    _entryRects.Add(new Rectangle(padX, y, maxContentW - padX * 2, headerH));
                    y += headerH;
                }
                else
                {
                    _entryRects.Add(new Rectangle(padX, y, maxContentW - padX * 2, itemH));
                    y += itemH;
                    if (i + 1 < _entries.Count && !_entries[i + 1].IsSeparator && !_entries[i + 1].IsHeader)
                    {
                        y += itemGap;
                    }
                }
            }

            return new Size(maxContentW, y + padY);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            g.Clear(_bgColor);

            int radius = S(5);
            int leftInset = S(8);
            int iconW = S(15);
            int iconTextGap = S(8);
            int sepInset = S(10);

            for (int i = 0; i < _entries.Count && i < _entryRects.Count; i++)
            {
                var entry = _entries[i];
                Rectangle r = _entryRects[i];

                if (entry.IsSeparator)
                {
                    int lineY = r.Top + r.Height / 2;
                    using (var pen = new Pen(_sepColor, 1f))
                    {
                        g.DrawLine(pen, sepInset, lineY, this.ClientSize.Width - sepInset - 1, lineY);
                    }
                    continue;
                }

                if (entry.IsHeader)
                {
                    int xCur = r.Left + leftInset;
                    if (!entry.StatusDotColor.IsEmpty)
                    {
                        int dotSize = S(5.5f);
                        int dotX = xCur + (iconW - dotSize) / 2;
                        int dotY = r.Top + (r.Height - dotSize) / 2;
                        using (var halo = new SolidBrush(Color.FromArgb(_isDark ? 48 : 38, entry.StatusDotColor)))
                        using (var dotBrush = new SolidBrush(entry.StatusDotColor))
                        {
                            int haloPad = Math.Max(1, S(2));
                            g.FillEllipse(halo, dotX - haloPad, dotY - haloPad, dotSize + haloPad * 2, dotSize + haloPad * 2);
                            g.FillEllipse(dotBrush, dotX, dotY, dotSize, dotSize);
                        }
                        xCur += iconW + iconTextGap;
                    }

                    int rightEdge = r.Right - leftInset;
                    int subWidth = 0;
                    if (!string.IsNullOrEmpty(entry.Subtitle))
                    {
                        Size subSz = TextRenderer.MeasureText(
                            g,
                            entry.Subtitle,
                            _headerSubFont,
                            new Size(int.MaxValue, int.MaxValue),
                            TextFormatFlags.NoPadding | TextFormatFlags.SingleLine
                        );
                        subWidth = subSz.Width + S(6);
                        Rectangle subRect = new Rectangle(rightEdge - subSz.Width, r.Top, subSz.Width, r.Height);
                        TextRenderer.DrawText(
                            g,
                            entry.Subtitle,
                            _headerSubFont,
                            subRect,
                            _mutedTextColor,
                            TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding
                        );
                    }

                    Rectangle hdrRect = new Rectangle(xCur, r.Top, Math.Max(10, rightEdge - subWidth - xCur), r.Height);
                    TextRenderer.DrawText(
                        g,
                        entry.Text ?? "",
                        _headerFont,
                        hdrRect,
                        _headerTitleColor,
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding
                    );
                    continue;
                }

                bool isHovered = (i == _hoverIndex);
                bool isPressed = (i == _pressedIndex);
                bool isActive = isHovered || isPressed;
                if (isActive)
                {
                    Color fill = entry.IsDestructive
                        ? (isPressed ? _dangerPressedColor : _dangerHoverColor)
                        : (isPressed ? _pressedColor : _hoverColor);
                    using (var path = CreateRoundedRectPath(new RectangleF(r.X, r.Y, r.Width - 1f, r.Height - 1f), radius))
                    using (var br = new SolidBrush(fill))
                    {
                        g.FillPath(br, path);
                    }
                }

                Color icColor = (entry.IsDestructive && isActive)
                    ? _dangerTextColor
                    : (entry.IsAccentWarning ? _warnColor : _iconColor);
                Color txtColor = (entry.IsDestructive && isActive) ? _dangerTextColor : _textColor;

                Rectangle iconRect = new Rectangle(r.Left + leftInset, r.Top, iconW, r.Height);
                if (_iconFont != null && !string.IsNullOrEmpty(entry.Glyph))
                {
                    TextRenderer.DrawText(
                        g,
                        entry.Glyph,
                        _iconFont,
                        iconRect,
                        icColor,
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding
                    );
                }
                else
                {
                    int dot = S(5);
                    using (var br = new SolidBrush(icColor))
                    {
                        g.FillEllipse(br, iconRect.Left + (iconRect.Width - dot) / 2, iconRect.Top + (iconRect.Height - dot) / 2, dot, dot);
                    }
                }

                Rectangle textRect = new Rectangle(
                    iconRect.Right + iconTextGap,
                    r.Top,
                    r.Right - (iconRect.Right + iconTextGap) - S(8),
                    r.Height
                );
                TextRenderer.DrawText(
                    g,
                    entry.Text ?? "",
                    _textFont,
                    textRect,
                    txtColor,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding
                );
            }

            if (!_hasWin11RoundedChrome)
            {
                using (var borderPen = new Pen(_borderColor, 1f))
                {
                    g.DrawRectangle(borderPen, 0, 0, this.ClientSize.Width - 1, this.ClientSize.Height - 1);
                }
            }
        }

        private static GraphicsPath CreateRoundedRectPath(RectangleF bounds, float radius)
        {
            float d = radius * 2f;
            var path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private bool IsActionable(int idx)
        {
            return idx >= 0 && idx < _entries.Count && !_entries[idx].IsSeparator && !_entries[idx].IsHeader;
        }

        private int HitTestItem(Point pt)
        {
            for (int i = 0; i < _entries.Count && i < _entryRects.Count; i++)
            {
                if (!IsActionable(i)) continue;
                if (_entryRects[i].Contains(pt)) return i;
            }
            return -1;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            int idx = HitTestItem(e.Location);
            if (idx != _hoverIndex)
            {
                _hoverIndex = idx;
                Invalidate();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            if (_hoverIndex != -1 || _pressedIndex != -1)
            {
                _hoverIndex = -1;
                _pressedIndex = -1;
                Invalidate();
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Left) return;
            int idx = HitTestItem(e.Location);
            if (idx != _pressedIndex)
            {
                _pressedIndex = idx;
                Invalidate();
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (e.Button != MouseButtons.Left) return;
            int idx = HitTestItem(e.Location);
            int pressed = _pressedIndex;
            _pressedIndex = -1;
            Invalidate();
            if (idx >= 0 && idx == pressed)
            {
                ExecuteEntry(idx);
            }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (e.KeyCode == Keys.Escape)
            {
                e.Handled = true;
                Dismiss();
            }
            else if (e.KeyCode == Keys.Down)
            {
                e.Handled = true;
                MoveSelection(1);
            }
            else if (e.KeyCode == Keys.Up)
            {
                e.Handled = true;
                MoveSelection(-1);
            }
            else if (e.KeyCode == Keys.Enter || e.KeyCode == Keys.Space)
            {
                e.Handled = true;
                if (IsActionable(_hoverIndex))
                {
                    ExecuteEntry(_hoverIndex);
                }
            }
        }

        private void MoveSelection(int delta)
        {
            if (_entries.Count == 0) return;
            int cur = _hoverIndex;
            for (int step = 0; step < _entries.Count; step++)
            {
                if (cur < 0)
                {
                    cur = delta > 0 ? 0 : _entries.Count - 1;
                }
                else
                {
                    cur = (cur + delta + _entries.Count) % _entries.Count;
                }
                if (IsActionable(cur))
                {
                    _hoverIndex = cur;
                    Invalidate();
                    return;
                }
            }
        }

        private void ExecuteEntry(int index)
        {
            if (index < 0 || index >= _entries.Count) return;
            Action callback = _entries[index].OnClick;
            Dismiss();
            if (callback != null)
            {
                try { callback(); } catch { }
            }
        }

        protected override void OnDeactivate(EventArgs e)
        {
            base.OnDeactivate(e);
            Dismiss();
        }

        public void Dismiss()
        {
            if (_closing) return;
            _closing = true;
            try { this.Close(); } catch { }
        }
    }

    internal sealed class T3ToolsTrayForm : Form
    {
        private const string AutoStartRegPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AutoStartValueName = "T3Tools";

        private static readonly Color ColBgDark = Color.FromArgb(11, 12, 15);        // --pt-bg #0b0c0f
        private static readonly Color ColFgDark = Color.FromArgb(243, 244, 246);     // --pt-fg #f3f4f6
        private static readonly Color ColMutedDark = Color.FromArgb(156, 163, 175);  // --pt-muted #9ca3af
        private static readonly Color ColAccentDark = Color.FromArgb(99, 102, 241);  // --pt-accent #6366f1

        private static readonly Color ColBgLight = Color.FromArgb(255, 255, 255);    // --pt-bg #ffffff
        private static readonly Color ColFgLight = Color.FromArgb(17, 24, 39);       // --pt-fg #111827
        private static readonly Color ColMutedLight = Color.FromArgb(100, 116, 139); // --pt-muted #64748b
        private static readonly Color ColAccentLight = Color.FromArgb(79, 70, 229);  // --pt-accent #4f46e5

        private readonly bool _forceStartInTray;
        private readonly bool _skipStartupLaunchT3;
        private readonly string _pluginDataDir;
        private readonly string _settingsPath;
        private readonly string _runtimePath;
        private readonly string _trayConfigPath;
        private readonly string _authToken;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        private readonly ChildProcessJob _childJob = new ChildProcessJob();
        private Process _daemonProcess;
        private bool _ownsDaemon;
        private string _daemonUrl = "http://127.0.0.1:17373";
        private int _daemonPid;
        private string _daemonVersion = "0.1.0";
        private string _lastDaemonError = "";
        private bool _daemonReady;

        private bool _autoAttach = true;
        private bool _launchT3OnStartup = true;
        private bool _minimizeToTray = true;
        private bool _closeT3ToTray = false;
        private bool _startMinimizedToTray = false;
        private bool _autoPatchLauncher = true;
        private bool _launchOnStartup = false;
        private int _startupLaunchT3Attempted;

        private bool _cdpConnected;
        private int _cdpTargets;
        private int _cdpPort;
        private bool _t3UiRunning;
        private bool _t3WindowHidden;
        private bool _shownT3HiddenBalloon;
        private readonly object _t3WindowLock = new object();
        private IntPtr _hiddenT3Hwnd = IntPtr.Zero;
        private int _hiddenT3Pid = 0;
        private int _lastT3WindowEventSeq = 0;
        private Thread _t3WindowEventThread;
        private HttpWebRequest _activeWindowEventReq;
        private bool _wasAttachedOnce;
        private bool _shownMinimizeHint;
        private volatile bool _exiting;
        private readonly object _daemonStartLock = new object();
        private int _pollingNow;
        private bool _recovering;
        private int _generation;
        private bool _breakerOpen;
        private bool _started;
        private int _healthMisses;
        private readonly Stopwatch _probeOutage = new Stopwatch();
        private const int HealthGraceSeconds = 60;
        private DateTime _healthySince;
        private int _displayedPid;
        private readonly Queue<DateTime> _restartTimes = new Queue<DateTime>();
        private System.Threading.Timer _retryTimer;
        private Action _recordExit;
        private Func<bool> _drainLogs;
        private Process _expectedExit;
        private bool _webViewStarted;
        private bool _pageReady;
        private bool _darkTheme = true;
        private DateTime _lastLocalThemeChangeUtc = DateTime.MinValue;
        private DateTime _lastShownUtc = DateTime.MinValue;
        private int _alertPid;
        private int _lastNotifiedAlertSeq = -1;
        private string _balloonMode = "default";
        private bool _updateHasNew;
        private bool _updateCanAuto;
        private bool _updateIsSkipped;
        private string _updateLatestVersion = "";
        private string _updateStatus = "idle";
        private int _updateProgress;
        private long _updateDownloadSize;
        private string _updateReleaseUrl = "";
        private string _updateStagedZip = "";
        private string _updateStagedSha = "";
        private string _updateStagedVersion = "";
        private string _updateInstallDir = "";
        private string _lastNotifiedUpdateVersion = "";
        private string _lastJustUpdatedVersion = "";
        private string _lastNotifiedUpdateError = "";
        private bool _updateSwapLaunched;
        private TrayBadgeState _currentBadge = TrayBadgeState.Starting;

        private Panel _webHostPanel;
        private Label _fallbackLabel;
        private Button _fallbackOpenBtn;
        private WebView2Host _webView;

        private NotifyIcon _trayIcon;
        private FluentTrayMenuForm _activeTrayMenu;
        private string _pendingView;

        private System.Windows.Forms.Timer _pollTimer;
        private System.Windows.Forms.Timer _idleMemTimer;
        private Thread _ipcThread;
        private EventWaitHandle _wakeEvent;
        private EventWaitHandle _quitEvent;
        private ManualResetEvent _ipcStopEvent;

        public T3ToolsTrayForm(bool forceStartInTray, EventWaitHandle wakeEvent, EventWaitHandle quitEvent)
            : this(forceStartInTray, false, wakeEvent, quitEvent)
        {
        }

        public T3ToolsTrayForm(bool forceStartInTray, bool skipStartupLaunchT3, EventWaitHandle wakeEvent, EventWaitHandle quitEvent)
        {
            _forceStartInTray = forceStartInTray;
            _skipStartupLaunchT3 = skipStartupLaunchT3;
            _wakeEvent = wakeEvent;
            _quitEvent = quitEvent;
            _ipcStopEvent = new ManualResetEvent(false);

            string home = Environment.GetEnvironmentVariable("USERPROFILE");
            if (string.IsNullOrEmpty(home))
            {
                home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            }
            string overrideDir = Environment.GetEnvironmentVariable("T3TOOLS_DIR");
            _pluginDataDir = string.IsNullOrEmpty(overrideDir) ? Path.Combine(home, ".t3tools") : overrideDir;
            _settingsPath = Path.Combine(_pluginDataDir, "settings.json");
            _runtimePath = Path.Combine(_pluginDataDir, "runtime.json");
            _trayConfigPath = Path.Combine(_pluginDataDir, "tray-config.json");
            _authToken = GenerateHexToken(24);

            LoadInitialPreferences();
            InitializeFormUi();
            InitializeTrayIcon();
            StartIpcListener();
            StartT3WindowEventListener();

            SystemEvents.SessionEnding += OnSessionEnding;
        }

        private static string GenerateHexToken(int byteCount)
        {
            byte[] buf = new byte[byteCount];
            using (var rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(buf);
            }
            var sb = new StringBuilder(byteCount * 2);
            for (int i = 0; i < buf.Length; i++) sb.Append(buf[i].ToString("x2"));
            return sb.ToString();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeMethods.ApplyTitleBarTheme(this.Handle, _darkTheme);
        }

        private void StartSupervisor()
        {
            lock (_daemonStartLock)
            {
                if (_started || _exiting) return;
                _started = true;
                QueueRecovery(false, true);
            }
        }

        private void QueueRecovery(bool manual, bool initial = false)
        {
            lock (_daemonStartLock)
            {
                if (_exiting || _recovering) return;
                if (manual)
                {
                    _restartTimes.Clear();
                    _breakerOpen = false;
                    if (_retryTimer != null) _retryTimer.Dispose();
                    _retryTimer = null;
                }
                if (_breakerOpen || _retryTimer != null) return;
                int delay = 0;
                if (!initial && !manual)
                {
                    DateTime now = DateTime.UtcNow;
                    while (_restartTimes.Count > 0 && (now - _restartTimes.Peek()).TotalMinutes >= 2)
                        _restartTimes.Dequeue();
                    if (_restartTimes.Count >= 5)
                    {
                        _breakerOpen = true;
                        _lastDaemonError = "后台多次重启失败，请右键选择“重启”";
                        TrayLog.Event("automatic recovery paused", true);
                        SafeInvoke(delegate { UpdateTrayIndicator(); });
                        return;
                    }
                    delay = new int[] { 1000, 2000, 5000, 10000, 15000 }[_restartTimes.Count];
                    _restartTimes.Enqueue(now);
                }
                System.Threading.Timer scheduled = null;
                scheduled = new System.Threading.Timer(delegate
                {
                    lock (_daemonStartLock)
                    {
                        if (_exiting || _retryTimer != scheduled) return;
                        scheduled.Dispose();
                        _retryTimer = null;
                        _recovering = true;
                        _generation++;
                        _healthMisses = 0;
                        _probeOutage.Reset();
                    }
                    try { EnsureDaemonStartedAndPoll(manual); }
                    catch (Exception ex) { TrayLog.Event("recovery failed: " + ex, true); }
                    finally
                    {
                        lock (_daemonStartLock)
                        {
                            _recovering = false;
                            if (!_exiting && (!_daemonReady || (_ownsDaemon && _daemonProcess != null && _daemonProcess.HasExited)))
                                QueueRecovery(false);
                        }
                    }
                }, null, Timeout.Infinite, Timeout.Infinite);
                _retryTimer = scheduled;
                scheduled.Change(delay, Timeout.Infinite);
            }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            _lastShownUtc = DateTime.UtcNow;
            StartSupervisor();
            EnsureWebViewInitialized();
        }

        protected override void SetVisibleCore(bool value)
        {
            if (!IsHandleCreated && (_forceStartInTray || _startMinimizedToTray))
            {
                CreateHandle();
                value = false;
                StartSupervisor();
            }
            base.SetVisibleCore(value);
        }

        private void LoadInitialPreferences()
        {
            try
            {
                if (File.Exists(_settingsPath))
                {
                    var dict = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_settingsPath, Encoding.UTF8));
                    if (dict != null)
                    {
                        _autoAttach = GetBool(dict, "autoAttachT3", true);
                        _launchT3OnStartup = GetBool(dict, "launchT3OnStartup", true);
                        _minimizeToTray = GetBool(dict, "minimizeToTray", true);
                        _closeT3ToTray = GetBool(dict, "closeT3ToTray", false);
                        _startMinimizedToTray = GetBool(dict, "startMinimizedToTray", false);
                        _autoPatchLauncher = GetBool(dict, "autoPatchLauncher", true);
                        string theme = GetString(dict, "theme", "dark");
                        _darkTheme = !string.Equals(theme, "light", StringComparison.OrdinalIgnoreCase);
                        int port = GetInt(dict, "port", 17373);
                        if (port >= 1024 && port <= 65535)
                        {
                            _daemonUrl = "http://127.0.0.1:" + port;
                        }
                    }
                }
            }
            catch { }

            _launchOnStartup = ReadAutoStartEnabled();
        }

        private void InitializeFormUi()
        {
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            int w = Math.Min(1160, Math.Max(820, (int)(wa.Width * 0.82)));
            int h = Math.Min(780, Math.Max(580, (int)(wa.Height * 0.84)));

            Color initBg = _darkTheme ? ColBgDark : ColBgLight;
            Color initFg = _darkTheme ? ColFgDark : ColFgLight;
            Color initMuted = _darkTheme ? ColMutedDark : ColMutedLight;
            Color initAccent = _darkTheme ? ColAccentDark : ColAccentLight;

            this.Text = "T3Tools";
            this.FormBorderStyle = FormBorderStyle.Sizable;
            this.MaximizeBox = true;
            this.MinimizeBox = true;
            this.MinimumSize = new Size(760, 520);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.ClientSize = new Size(w, h);
            this.BackColor = initBg;
            this.ForeColor = initFg;
            this.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            this.Icon = TrayIconFactory.CreateStatusIcon(TrayBadgeState.Starting, 32);

            this.Resize += OnFormResize;
            this.FormClosing += OnFormClosing;

            _webHostPanel = new Panel();
            _webHostPanel.Dock = DockStyle.Fill;
            _webHostPanel.BackColor = initBg;
            _webHostPanel.Resize += delegate
            {
                if (_webView != null) _webView.UpdateBounds();
            };
            this.Controls.Add(_webHostPanel);

            _fallbackLabel = new Label();
            _fallbackLabel.Text = "正在启动 T3Tools 并加载界面...";
            _fallbackLabel.ForeColor = initMuted;
            _fallbackLabel.BackColor = initBg;
            _fallbackLabel.AutoSize = false;
            _fallbackLabel.TextAlign = ContentAlignment.MiddleCenter;
            _fallbackLabel.Dock = DockStyle.Fill;
            _webHostPanel.Controls.Add(_fallbackLabel);

            _fallbackOpenBtn = new Button();
            _fallbackOpenBtn.Text = "在浏览器打开看板";
            _fallbackOpenBtn.Visible = false;
            _fallbackOpenBtn.FlatStyle = FlatStyle.Flat;
            _fallbackOpenBtn.FlatAppearance.BorderSize = 0;
            _fallbackOpenBtn.BackColor = initAccent;
            _fallbackOpenBtn.ForeColor = Color.White;
            _fallbackOpenBtn.Size = new Size(164, 36);
            _fallbackOpenBtn.Anchor = AnchorStyles.None;
            _fallbackOpenBtn.Click += delegate { OpenDashboardInBrowser(); };
            _webHostPanel.Controls.Add(_fallbackOpenBtn);

            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 2000;
            _pollTimer.Tick += delegate { PollStatusAsync(); };
            _pollTimer.Start();

            // Defer WebView2 low-memory trim until hidden for 15 minutes so tray clicks restore instantaneously
            _idleMemTimer = new System.Windows.Forms.Timer();
            _idleMemTimer.Interval = 15 * 60 * 1000;
            _idleMemTimer.Tick += delegate
            {
                _idleMemTimer.Stop();
                if (!this.Visible && _webView != null && _webView.IsReady)
                {
                    _webView.SetMemoryLow(true);
                }
            };
        }

        private void ApplyWindowTheme(bool dark)
        {
            _darkTheme = dark;
            Color bg = dark ? ColBgDark : ColBgLight;
            Color fg = dark ? ColFgDark : ColFgLight;
            Color muted = dark ? ColMutedDark : ColMutedLight;
            Color accent = dark ? ColAccentDark : ColAccentLight;

            this.BackColor = bg;
            this.ForeColor = fg;
            if (_webHostPanel != null) _webHostPanel.BackColor = bg;
            if (_fallbackLabel != null)
            {
                _fallbackLabel.BackColor = bg;
                _fallbackLabel.ForeColor = muted;
            }
            if (_fallbackOpenBtn != null) _fallbackOpenBtn.BackColor = accent;
            if (this.IsHandleCreated) NativeMethods.ApplyTitleBarTheme(this.Handle, dark);
            if (_webView != null) _webView.SetBackgroundColor(bg);
        }

        private void EnsureWebViewInitialized()
        {
            if (_webViewStarted || !_daemonReady || _exiting || this.IsDisposed) return;
            _webViewStarted = true;
            try
            {
                string wvData = Path.Combine(_pluginDataDir, "webview2-data");
                _webView = new WebView2Host(
                    _webHostPanel,
                    wvData,
                    OnWebMessage,
                    OnWebViewReady,
                    OnWebViewError
                );
                _webView.SetBackgroundColor(_darkTheme ? ColBgDark : ColBgLight);
                string initialUrl = _daemonUrl + "/?desktop=1";
                if (!string.IsNullOrEmpty(_pendingView))
                {
                    initialUrl += "&view=" + Uri.EscapeDataString(_pendingView);
                }
                _webView.Initialize(initialUrl, this.Visible);
            }
            catch (Exception ex)
            {
                OnWebViewError(ex.Message);
            }
        }

        private void OnWebViewReady()
        {
            SafeInvoke(delegate
            {
                if (_fallbackLabel != null) _fallbackLabel.Visible = false;
                if (_fallbackOpenBtn != null) _fallbackOpenBtn.Visible = false;
                if (_webView != null)
                {
                    _webView.UpdateBounds();
                    _webView.SetVisible(this.Visible);
                    _webView.SetMemoryLow(!this.Visible);
                }
                PushHostStateToWebView();
            });
        }

        private void OnWebViewError(string reason)
        {
            SafeInvoke(delegate
            {
                if (_fallbackLabel != null)
                {
                    _fallbackLabel.Visible = true;
                    _fallbackLabel.Text = "内嵌 WebView2 初始化失败：" + reason + "\n\n后台自动吸附与托盘服务仍在正常运行，可点击下方按钮在浏览器打开完整看板。";
                }
                if (_fallbackOpenBtn != null)
                {
                    _fallbackOpenBtn.Location = new Point(
                        (_webHostPanel.ClientSize.Width - _fallbackOpenBtn.Width) / 2,
                        (_webHostPanel.ClientSize.Height / 2) + 46
                    );
                    _fallbackOpenBtn.Visible = true;
                    _fallbackOpenBtn.BringToFront();
                }
            });
        }

        private void OnWebMessage(string rawJson)
        {
            try
            {
                var msg = _json.Deserialize<Dictionary<string, object>>(rawJson);
                if (msg == null) return;
                string action = GetString(msg, "action", "");

                if (action == "getHostState")
                {
                    _pageReady = true;
                    PushHostStateToWebView();
                    FlushPendingViewToWebView();
                }
                else if (action == "hideToTray")
                {
                    SafeInvoke(delegate { HideToTray(true); });
                }
                else if (action == "openExternal")
                {
                    OpenDashboardInBrowser();
                }
                else if (action == "exitApp")
                {
                    SafeInvoke(delegate { ExitApplication(); });
                }
                else if (action == "setAutoStart")
                {
                    bool want = GetBool(msg, "enabled", false);
                    bool ok = WriteAutoStartEnabled(want);
                    _launchOnStartup = ok ? want : ReadAutoStartEnabled();
                    PushHostStateToWebView();
                }
                else if (action == "setTheme")
                {
                    string theme = GetString(msg, "theme", "dark");
                    bool nextDark = !string.Equals(theme, "light", StringComparison.OrdinalIgnoreCase);
                    _lastLocalThemeChangeUtc = DateTime.UtcNow;
                    SafeInvoke(delegate { ApplyWindowTheme(nextDark); });
                }
                else if (action == "settingsChanged")
                {
                    var s = GetDict(msg, "settings");
                    if (s != null)
                    {
                        _autoAttach = GetBool(s, "autoAttachT3", _autoAttach);
                        _launchT3OnStartup = GetBool(s, "launchT3OnStartup", _launchT3OnStartup);
                        _minimizeToTray = GetBool(s, "minimizeToTray", _minimizeToTray);
                        _closeT3ToTray = GetBool(s, "closeT3ToTray", _closeT3ToTray);
                        _startMinimizedToTray = GetBool(s, "startMinimizedToTray", _startMinimizedToTray);
                        _autoPatchLauncher = GetBool(s, "autoPatchLauncher", _autoPatchLauncher);
                        if (s.ContainsKey("theme"))
                        {
                            string nextTheme = GetString(s, "theme", "");
                            if (string.Equals(nextTheme, "light", StringComparison.OrdinalIgnoreCase) ||
                                string.Equals(nextTheme, "dark", StringComparison.OrdinalIgnoreCase))
                            {
                                bool nextDark = !string.Equals(nextTheme, "light", StringComparison.OrdinalIgnoreCase);
                                _lastLocalThemeChangeUtc = DateTime.UtcNow;
                                SafeInvoke(delegate { ApplyWindowTheme(nextDark); });
                            }
                        }
                    }
                    PollStatusAsync();
                }
                else if (action == "confirmRelaunchT3")
                {
                    SafeInvoke(delegate { ConfirmAndRelaunchT3(); });
                }
                else if (action == "focusT3Window")
                {
                    SafeInvoke(delegate { FocusOrLaunchT3Code(); });
                }
                else if (action == "hideT3Window")
                {
                    SafeInvoke(delegate { HideT3CodeWindow(false); });
                }
                else if (action == "quitT3Window")
                {
                    SafeInvoke(delegate { QuitT3CodeGracefully(); });
                }
                else if (action == "pickT3Executable")
                {
                    SafeInvoke(delegate { PickT3Executable(); });
                }
                else if (action == "checkAppUpdate")
                {
                    TriggerAppUpdateCheck();
                }
                else if (action == "installAppUpdate")
                {
                    TriggerAppUpdateInstall();
                }
                else if (action == "openUrl")
                {
                    string targetUrl = GetString(msg, "url", "");
                    OpenAllowedExternalUrl(targetUrl);
                }
            }
            catch { }
        }

        private void PushHostStateToWebView()
        {
            if (_webView == null || !_webView.IsReady) return;
            var payload = new Dictionary<string, object>();
            payload["type"] = "hostState";
            payload["isDesktop"] = true;
            payload["t3UiRunning"] = _t3UiRunning;
            payload["t3WindowHidden"] = _t3WindowHidden;
            payload["closeT3ToTray"] = _closeT3ToTray;
            payload["launchOnStartup"] = _launchOnStartup;
            payload["cdpConnected"] = _cdpConnected;
            string json = _json.Serialize(payload);
            SafeInvoke(delegate
            {
                if (_webView != null && _webView.IsReady) _webView.PostJson(json);
            });
        }

        private void PushToastToWebView(string message)
        {
            if (string.IsNullOrEmpty(message)) return;
            var payload = new Dictionary<string, object>();
            payload["type"] = "toast";
            payload["message"] = message;
            string json = _json.Serialize(payload);
            SafeInvoke(delegate
            {
                if (_webView != null && _webView.IsReady) _webView.PostJson(json);
            });
        }

        private void FlushPendingViewToWebView()
        {
            if (!_pageReady || string.IsNullOrEmpty(_pendingView) || _webView == null || !_webView.IsReady) return;
            string v = _pendingView;
            _pendingView = null;
            SafeInvoke(delegate
            {
                if (_webView != null && _webView.IsReady)
                {
                    _webView.PostJson(v == "errors" ? "{\"type\":\"navigate\",\"view\":\"models\",\"focusErrors\":true}" :
                        "{\"type\":\"navigate\",\"view\":\"" + v + "\"}");
                }
            });
        }

        private void InitializeTrayIcon()
        {
            _trayIcon = new NotifyIcon();
            _trayIcon.Icon = TrayIconFactory.CreateStatusIcon(TrayBadgeState.Starting, 32);
            _trayIcon.Text = "T3Tools - 正在启动...";
            _trayIcon.Visible = true;
            _trayIcon.BalloonTipClicked += delegate
            {
                if (_balloonMode == "t3-hidden")
                {
                    ShowAndFocusT3CodeWindow();
                }
                else if (_balloonMode == "update")
                {
                    if (_updateCanAuto && _updateHasNew)
                    {
                        ShowMainWindow("settings");
                        if (_updateStatus == "available" || _updateStatus == "error")
                        {
                            TriggerAppUpdateInstall();
                        }
                    }
                    else if (!string.IsNullOrEmpty(_updateReleaseUrl))
                    {
                        OpenAllowedExternalUrl(_updateReleaseUrl);
                    }
                    else
                    {
                        ShowMainWindow("settings");
                    }
                }
                else
                {
                    ShowMainWindow(_balloonMode == "errors" ? "errors" : (_balloonMode == "settings" ? "settings" : null));
                }
            };
            _trayIcon.MouseUp += delegate(object s, MouseEventArgs me)
            {
                if (me.Button == MouseButtons.Right)
                {
                    ShowFluentTrayMenu(Cursor.Position);
                }
                else if (me.Button == MouseButtons.Left)
                {
                    DismissActiveTrayMenu();
                    if (this.Visible)
                    {
                        if ((DateTime.UtcNow - _lastShownUtc).TotalMilliseconds > 400)
                        {
                            HideToTray(false);
                        }
                    }
                    else
                    {
                        ShowMainWindow();
                    }
                }
            };
        }

        private void DismissActiveTrayMenu()
        {
            if (_activeTrayMenu != null)
            {
                var prev = _activeTrayMenu;
                _activeTrayMenu = null;
                prev.Dismiss();
            }
        }

        private Color GetStatusDotColor()
        {
            if (!string.IsNullOrEmpty(_lastDaemonError)) return Color.FromArgb(239, 68, 68);
            if (!_autoAttach) return Color.FromArgb(156, 163, 175);
            if (_cdpConnected) return Color.FromArgb(34, 197, 94);
            if (_t3UiRunning) return Color.FromArgb(245, 158, 11);
            return Color.FromArgb(99, 102, 241);
        }

        private void ShowFluentTrayMenu(Point cursorPos)
        {
            DismissActiveTrayMenu();

            string verTag = "v" + (string.IsNullOrEmpty(_daemonVersion) ? "0.1.0" : _daemonVersion);
            var entries = new List<FluentTrayMenuEntry>();
            entries.Add(FluentTrayMenuEntry.Header("T3Tools", verTag, GetStatusDotColor()));
            entries.Add(FluentTrayMenuEntry.Separator());
            if (_updateHasNew && !string.IsNullOrEmpty(_updateLatestVersion))
            {
                if (_updateStatus == "downloading" || _updateStatus == "verifying" || _updateStatus == "ready")
                {
                    string dlLabel = _updateStatus == "downloading"
                        ? string.Format("正在下载 v{0} ({1}%)...", _updateLatestVersion, _updateProgress)
                        : string.Format("正在准备更新 v{0}...", _updateLatestVersion);
                    entries.Add(FluentTrayMenuEntry.Item(dlLabel, "\uE896", delegate { ShowMainWindow("settings"); }));
                }
                else if (_updateCanAuto)
                {
                    string upVer = _updateLatestVersion;
                    entries.Add(FluentTrayMenuEntry.Item(
                        "立即更新到 v" + upVer,
                        "\uE896",
                        delegate { TriggerAppUpdateInstall(); },
                        true
                    ));
                }
                else
                {
                    string relUrl = _updateReleaseUrl;
                    entries.Add(FluentTrayMenuEntry.Item(
                        "新版本 v" + _updateLatestVersion + "（前往下载）",
                        "\uE896",
                        delegate { OpenAllowedExternalUrl(relUrl); },
                        true
                    ));
                }
                entries.Add(FluentTrayMenuEntry.Separator());
            }
            entries.Add(FluentTrayMenuEntry.Item(
                "主窗口",
                "\uE80F",
                delegate { ShowMainWindow(); }
            ));
            if (_t3WindowHidden)
            {
                entries.Add(FluentTrayMenuEntry.Item(
                    "显示 T3 Code",
                    "\uE8A7",
                    delegate { ShowAndFocusT3CodeWindow(); },
                    true
                ));
            }
            else if (_cdpConnected || (_t3UiRunning && !_autoAttach))
            {
                entries.Add(FluentTrayMenuEntry.Item(
                    "隐藏 T3 Code",
                    "\uE738",
                    delegate { HideT3CodeWindow(false); }
                ));
            }
            else if (_t3UiRunning)
            {
                entries.Add(FluentTrayMenuEntry.Item(
                    "重启 T3 Code 并吸附",
                    "\uE72C",
                    delegate { ConfirmAndRelaunchT3(); },
                    true
                ));
                entries.Add(FluentTrayMenuEntry.Item(
                    "隐藏 T3 Code",
                    "\uE738",
                    delegate { HideT3CodeWindow(false); }
                ));
            }
            else
            {
                entries.Add(FluentTrayMenuEntry.Item(
                    "启动 T3 Code",
                    "\uE768",
                    delegate { LaunchT3Code(); },
                    true
                ));
            }
            if (_t3WindowHidden || _cdpConnected || _t3UiRunning)
            {
                entries.Add(FluentTrayMenuEntry.Item(
                    "退出 T3 Code",
                    "\uE8BB",
                    delegate { QuitT3CodeGracefully(); },
                    false,
                    true
                ));
            }
            entries.Add(FluentTrayMenuEntry.Item(
                "重启",
                "\uE72C",
                delegate { RestartApplication(); }
            ));
            entries.Add(FluentTrayMenuEntry.Separator());
            entries.Add(FluentTrayMenuEntry.Item(
                "退出",
                "\uE7E8",
                delegate { ExitApplication(); },
                false,
                true
            ));

            bool trayDark = NativeMethods.IsSystemTrayDarkTheme();
            var menu = new FluentTrayMenuForm(entries, trayDark);
            menu.FormClosed += delegate
            {
                if (ReferenceEquals(_activeTrayMenu, menu))
                {
                    _activeTrayMenu = null;
                }
                menu.Dispose();
            };
            _activeTrayMenu = menu;
            menu.ShowAtCursor(cursorPos);
        }

        private void StartIpcListener()
        {
            _ipcThread = new Thread(delegate()
            {
                var handles = new WaitHandle[] { _ipcStopEvent, _wakeEvent, _quitEvent };
                while (true)
                {
                    int idx = WaitHandle.WaitAny(handles);
                    if (idx == 0) break;
                    if (idx == 1)
                    {
                        SafeInvoke(delegate { ShowMainWindow(); });
                    }
                    else if (idx == 2)
                    {
                        SafeInvoke(delegate { ExitApplication(); });
                        break;
                    }
                }
            });
            _ipcThread.IsBackground = true;
            _ipcThread.Start();
        }

        private void OnFormResize(object sender, EventArgs e)
        {
            if (this.WindowState == FormWindowState.Minimized && _minimizeToTray)
            {
                HideToTray(true);
            }
            else if (_webView != null)
            {
                _webView.UpdateBounds();
            }
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (!_exiting && _minimizeToTray && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideToTray(true);
                return;
            }
            CleanupBeforeExit();
        }

        private void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            _exiting = true;
            SafeInvoke(CleanupBeforeExit);
        }

        protected override void WndProc(ref Message m)
        {
            const int WM_SYSCOMMAND = 0x0112;
            const int SC_MINIMIZE = 0xF020;
            if (m.Msg == WM_SYSCOMMAND && ((int)m.WParam & 0xFFF0) == SC_MINIMIZE && _minimizeToTray && !_exiting)
            {
                HideToTray(true);
                return;
            }
            base.WndProc(ref m);
        }

        private void HideToTray(bool showBalloon)
        {
            // Never toggle Form.ShowInTaskbar after creation: WinForms destroys/recreates the HWND
            // and breaks WebView2's parent surface. Form.Hide() removes the taskbar button natively.
            this.Hide();
            if (this.WindowState == FormWindowState.Minimized)
            {
                this.WindowState = FormWindowState.Normal;
            }
            if (_idleMemTimer != null)
            {
                _idleMemTimer.Stop();
                _idleMemTimer.Start();
            }
            if (showBalloon && !_shownMinimizeHint && _trayIcon != null)
            {
                _shownMinimizeHint = true;
                try
                {
                    _balloonMode = "default";
                    _trayIcon.ShowBalloonTip(
                        2400,
                        "T3Tools 已缩放到托盘",
                        "正在后台自动吸附 T3 Code，单击托盘图标可随时恢复窗口。",
                        ToolTipIcon.Info
                    );
                }
                catch { }
            }
        }

        private void ShowMainWindow(string targetView = null)
        {
            if (_exiting) return;
            if (!string.IsNullOrEmpty(targetView))
            {
                _pendingView = targetView;
            }
            _lastShownUtc = DateTime.UtcNow;
            if (_idleMemTimer != null) _idleMemTimer.Stop();
            if (this.WindowState == FormWindowState.Minimized)
            {
                this.WindowState = FormWindowState.Normal;
            }
            if (!this.Visible) this.Show();
            this.Activate();
            NativeMethods.SetForegroundWindow(this.Handle);

            EnsureWebViewInitialized();
            if (_webView != null)
            {
                _webView.SetMemoryLow(false);
                _webView.SetVisible(true);
                _webView.UpdateBounds();
                PushHostStateToWebView();
                FlushPendingViewToWebView();
                _webView.PostJson("{\"type\":\"refresh\"}");
            }
            PollStatusAsync();
        }

        private void SafeInvoke(Action action)
        {
            if (this.IsDisposed || !this.IsHandleCreated) return;
            try
            {
                if (this.InvokeRequired) this.BeginInvoke(action);
                else action();
            }
            catch { }
        }

        private string ResolveCliPath(out string nodeExe)
        {
            nodeExe = null;
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string bundledNode = Path.Combine(exeDir, "runtime", "node.exe");
            if (File.Exists(bundledNode)) nodeExe = bundledNode;

            var candidates = new List<string>();
            candidates.Add(Path.GetFullPath(Path.Combine(exeDir, "app", "bin", "t3tools.mjs")));
            candidates.Add(Path.GetFullPath(Path.Combine(exeDir, "..", "bin", "t3tools.mjs")));
            candidates.Add(Path.GetFullPath(Path.Combine(exeDir, "bin", "t3tools.mjs")));

            try
            {
                if (File.Exists(_trayConfigPath))
                {
                    var cfg = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_trayConfigPath, Encoding.UTF8));
                    if (cfg != null)
                    {
                        string cfgNode = GetString(cfg, "nodeExe", "");
                        if (string.IsNullOrEmpty(nodeExe) && !string.IsNullOrEmpty(cfgNode) && File.Exists(cfgNode)) nodeExe = cfgNode;
                        string cfgCli = GetString(cfg, "cliPath", "");
                        if (!string.IsNullOrEmpty(cfgCli)) candidates.Add(cfgCli);
                        string cfgRoot = GetString(cfg, "repoRoot", "");
                        if (!string.IsNullOrEmpty(cfgRoot)) candidates.Add(Path.Combine(cfgRoot, "bin", "t3tools.mjs"));
                    }
                }
            }
            catch { }

            if (string.IsNullOrEmpty(nodeExe)) nodeExe = FindNodeExecutable();

            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c)) return c;
            }
            return null;
        }

        private static string FindNodeExecutable()
        {
            string envPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in envPath.Split(';'))
            {
                string trimmed = dir.Trim().Trim('"');
                if (string.IsNullOrEmpty(trimmed)) continue;
                string full = Path.Combine(trimmed, "node.exe");
                if (File.Exists(full)) return full;
            }
            string[] fallbacks = new string[]
            {
                @"C:\Program Files\nodejs\node.exe",
                @"C:\Program Files (x86)\nodejs\node.exe"
            };
            foreach (string fb in fallbacks)
            {
                if (File.Exists(fb)) return fb;
            }
            return "node.exe";
        }

        private void EnsureDaemonStartedAndPoll(bool manual)
        {
            string existingUrl;
            int existingPid;
            bool healthy = TryProbeRuntimeDaemon(out existingUrl, out existingPid);
            lock (_daemonStartLock)
            {
                if (_exiting) return;
                bool sameChild = _daemonProcess != null && !_daemonProcess.HasExited && _daemonProcess.Id == existingPid;
                if (healthy && !(manual && sameChild))
                {
                    if (!sameChild) StopChild("switching to external daemon", false);
                    _daemonUrl = existingUrl;
                    _daemonPid = existingPid;
                    _ownsDaemon = sameChild;
                    _daemonReady = true;
                    TrayLog.Event("ready pid=" + existingPid + " owned=" + sameChild);
                    TryAutoLaunchT3OnStartupAsync();
                    PollStatusAsync();
                    return;
                }
                _daemonReady = false;
                _healthySince = DateTime.MinValue;
                StopChild(manual ? "manual restart" : "health probe failed", healthy && sameChild);
            }

            string nodeExe;
            string cliPath = ResolveCliPath(out nodeExe);
            if (string.IsNullOrEmpty(cliPath))
            {
                _lastDaemonError = "未找到 bin/t3tools.mjs，请重新运行 scripts/install.ps1";
                SafeInvoke(delegate { OnWebViewError(_lastDaemonError); UpdateTrayIndicator(); });
                return;
            }

            try
            {
                Directory.CreateDirectory(_pluginDataDir);
                string crashReportDir = Path.Combine(_pluginDataDir, "crash-reports").TrimEnd('\\');
                Directory.CreateDirectory(crashReportDir);
                var psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                // Runtime compatibility is checked by the CLI before the daemon starts.
                // --report-on-fatalerror captures Node-initiated fatal reports (direct OS __fastfail requires external dumps).
                psi.Arguments = string.Format(
                    "--no-maglev --report-on-fatalerror \"--report-directory={0}\" \"{1}\" start --tray-host --patch-debug-arg",
                    crashReportDir,
                    cliPath
                );
                // Keep daemon CWD outside <installDir>\app so child processes (e.g. T3 Code) never hold a directory lock on app during auto-updates
                psi.WorkingDirectory = _pluginDataDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                psi.EnvironmentVariables["T3TOOLS_AUTH_TOKEN"] = _authToken;
                psi.EnvironmentVariables["T3TOOLS_TRAY_EXE"] = Application.ExecutablePath;

                var proc = new Process();
                proc.StartInfo = psi;

                string outLog = Path.Combine(_pluginDataDir, "daemon.out.log");
                string errLog = Path.Combine(_pluginDataDir, "daemon.err.log");
                var streamsEnded = new CountdownEvent(2);
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs args)
                {
                    if (args.Data == null) streamsEnded.Signal();
                    else TrayLog.Append(outLog, args.Data);
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs args)
                {
                    if (args.Data == null) streamsEnded.Signal();
                    else TrayLog.Append(errLog, args.Data);
                };

                lock (_daemonStartLock)
                {
                    if (_exiting) { proc.Dispose(); return; }
                    proc.Start();
                    int childPid = proc.Id;
                    var uptime = Stopwatch.StartNew();
                    object exitGate = new object();
                    bool recorded = false;
                    Action record = delegate
                    {
                        lock (exitGate)
                        {
                            if (recorded) return;
                            recorded = true;
                            int code = proc.ExitCode;
                            bool expected = _exiting || ReferenceEquals(_expectedExit, proc);
                            TrayLog.Event(string.Format("exited pid={0} uptimeSeconds={1:F2} code={2} (0x{2:X8}) {3}",
                                childPid, uptime.Elapsed.TotalSeconds, code, expected ? "expected" : "unexpected"), !expected);
                            if (!expected) ThreadPool.QueueUserWorkItem(delegate
                            {
                                lock (_daemonStartLock)
                                {
                                    if (!ReferenceEquals(proc, _daemonProcess) || !_ownsDaemon || _exiting) return;
                                    _daemonReady = false;
                                    if (code == 78)
                                    {
                                        _breakerOpen = true;
                                        if (_retryTimer != null) _retryTimer.Dispose();
                                        _retryTimer = null;
                                        _lastDaemonError = "Node.js 版本不兼容，请重新运行 scripts/install.ps1";
                                        TrayLog.Event("incompatible Node.js runtime, automatic recovery paused", true);
                                        SafeInvoke(delegate { UpdateTrayIndicator(); });
                                        return;
                                    }
                                    QueueRecovery(false);
                                }
                            });
                        }
                    };
                    _recordExit = record;
                    _drainLogs = delegate { return streamsEnded.Wait(500); };
                    TrayLog.Event("spawn pid=" + childPid);
                    proc.Exited += delegate { record(); };
                    _childJob.AddProcess(proc);
                    _daemonProcess = proc;
                    _daemonPid = proc.Id;
                    _ownsDaemon = true;
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    proc.EnableRaisingEvents = true;
                }
                _lastDaemonError = "";

                var startupWait = Stopwatch.StartNew();
                while (startupWait.Elapsed.TotalSeconds < HealthGraceSeconds)
                {
                    if (_exiting || proc.HasExited) break;
                    string probeUrl;
                    int probePid;
                    if (TryProbeRuntimeDaemon(out probeUrl, out probePid))
                    {
                        lock (_daemonStartLock)
                        {
                            if (_exiting) return;
                            _daemonUrl = probeUrl;
                            _daemonPid = probePid;
                            _ownsDaemon = probePid == proc.Id;
                            _daemonReady = true;
                        }
                        TrayLog.Event("ready pid=" + probePid + " owned=" + _ownsDaemon);
                        break;
                    }
                    Thread.Sleep(250);
                }

                if (_exiting) return;
                if (!_daemonReady)
                {
                    _lastDaemonError = proc.HasExited && proc.ExitCode == 78
                        ? "Node.js 版本不兼容，请重新运行 scripts/install.ps1"
                        : proc.HasExited
                        ? ("后台守护进程异常退出（退出码 " + proc.ExitCode + "），请查看 ~/.t3tools/daemon.err.log")
                        : "等待后台守护进程响应超时";
                    SafeInvoke(delegate { OnWebViewError(_lastDaemonError); });
                }
                else
                {
                    TryAutoLaunchT3OnStartupAsync();
                    SafeInvoke(delegate
                    {
                        if (this.Visible) EnsureWebViewInitialized();
                    });
                }
            }
            catch (Exception ex)
            {
                if (_exiting) return;
                TrayLog.Event("daemon start failed: " + ex, true);
                _lastDaemonError = "启动后台服务失败: " + ex.Message;
                SafeInvoke(delegate { OnWebViewError(_lastDaemonError); });
            }

            PollStatusAsync();
        }

        // Caller holds _daemonStartLock. This handle always belongs to a child spawned here.
        private void StopChild(string reason, bool requestShutdown)
        {
            Process child = _daemonProcess;
            if (child == null) return;
            if (!child.HasExited)
            {
                _expectedExit = child;
                if (requestShutdown && _ownsDaemon && child.Id == _daemonPid)
                {
                    TrayLog.Event("graceful shutdown pid=" + child.Id + " reason=" + reason);
                    string liveUrl;
                    int livePid;
                    try
                    {
                        if (TryProbeRuntimeDaemon(out liveUrl, out livePid) && livePid == child.Id)
                            HttpPostJson(liveUrl + "/api/shutdown", "{}", 1500);
                    }
                    catch (Exception ex) { TrayLog.Event("shutdown request failed: " + ex.Message, true); }
                    child.WaitForExit(3500);
                }
                if (!child.HasExited)
                {
                    TrayLog.Event("forced kill pid=" + child.Id + " reason=" + reason, true);
                    child.Kill();
                    if (!child.WaitForExit(1200)) throw new TimeoutException("Child process still alive");
                }
            }
            if (_drainLogs != null && !_drainLogs())
                TrayLog.Event("timed out draining daemon output pid=" + child.Id, true);
            _drainLogs = null;
            if (_recordExit != null) _recordExit();
            _recordExit = null;
            child.Dispose();
            _daemonProcess = null;
            _expectedExit = null;
            _ownsDaemon = false;
        }

        private bool TryProbeRuntimeDaemon(out string url, out int pid)
        {
            Dictionary<string, object> status;
            return TryProbeRuntimeDaemon(out url, out pid, out status);
        }

        private bool TryProbeRuntimeDaemon(out string url, out int pid, out Dictionary<string, object> data)
        {
            data = null;
            url = _daemonUrl;
            pid = 0;
            string started = null;
            try
            {
                if (File.Exists(_runtimePath))
                {
                    var rt = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_runtimePath, Encoding.UTF8));
                    string u = GetString(rt, "url", "");
                    int p = GetInt(rt, "pid", 0);
                    int port = GetInt(rt, "port", 0);
                    if (port < 1 || port > 65535 || u != "http://127.0.0.1:" + port) return false;
                    url = u;
                    pid = p;
                    started = GetString(rt, "startedAtMs", "");
                }
            }
            catch { }

            if (pid <= 0 || string.IsNullOrEmpty(started)) return false;
            try
            {
                var status = HttpGetJson(url + "/api/health", 2500, "daemon-health");
                if (status != null && GetBool(status, "ok", false))
                {
                    var payload = GetDict(status, "data");
                    if (GetString(payload, "state", "") != "running" || GetInt(payload, "pid", 0) != pid || GetString(payload, "startedAtMs", "") != started) return false;
                    data = payload;
                    return true;
                }
            }
            catch { }
            return false;
        }

        private static bool IsT3CodeProcessName(string name)
        {
            if (string.IsNullOrEmpty(name)) return false;
            string lower = name.ToLowerInvariant();
            bool match = lower.StartsWith("t3 code") || lower.StartsWith("t3code") || lower.StartsWith("t3-code") || lower.StartsWith("t3_code");
            if (!match) return false;
            if (lower.Contains("uninstall") || lower.Contains("helper") || lower.Contains("update")) return false;
            return true;
        }

        private static bool IsValidT3WindowHandle(IntPtr hwnd, out int pid)
        {
            pid = 0;
            if (hwnd == IntPtr.Zero) return false;
            try
            {
                if (!NativeMethods.IsWindow(hwnd)) return false;
                uint rawPid = 0;
                NativeMethods.GetWindowThreadProcessId(hwnd, out rawPid);
                if (rawPid == 0) return false;
                using (Process proc = Process.GetProcessById((int)rawPid))
                {
                    if (proc.HasExited || !IsT3CodeProcessName(proc.ProcessName)) return false;
                    pid = proc.Id;
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private IntPtr FindT3CodeMainWindowHandle(out int pid, bool includeHidden)
        {
            pid = 0;
            IntPtr tracked = IntPtr.Zero;
            lock (_t3WindowLock)
            {
                tracked = _hiddenT3Hwnd;
            }
            if (includeHidden && tracked != IntPtr.Zero)
            {
                int trackedPid;
                if (IsValidT3WindowHandle(tracked, out trackedPid))
                {
                    pid = trackedPid;
                    return tracked;
                }
                lock (_t3WindowLock)
                {
                    if (_hiddenT3Hwnd == tracked)
                    {
                        _hiddenT3Hwnd = IntPtr.Zero;
                        _hiddenT3Pid = 0;
                        _t3WindowHidden = false;
                    }
                }
            }

            try
            {
                IntPtr found = IntPtr.Zero;
                int foundPid = 0;
                var candidatePids = new HashSet<uint>();
                Process[] all = Process.GetProcesses();
                for (int i = 0; i < all.Length; i++)
                {
                    Process p = all[i];
                    try
                    {
                        if (!IsT3CodeProcessName(p.ProcessName)) continue;
                        candidatePids.Add((uint)p.Id);
                        if (found == IntPtr.Zero && p.MainWindowHandle != IntPtr.Zero)
                        {
                            found = p.MainWindowHandle;
                            foundPid = p.Id;
                        }
                    }
                    catch { }
                    finally
                    {
                        try { p.Dispose(); } catch { }
                    }
                }
                if (found != IntPtr.Zero)
                {
                    pid = foundPid;
                    return found;
                }
                if (includeHidden && candidatePids.Count > 0)
                {
                    IntPtr hiddenFound = IntPtr.Zero;
                    int hiddenPid = 0;
                    NativeMethods.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
                    {
                        uint wPid = 0;
                        NativeMethods.GetWindowThreadProcessId(hWnd, out wPid);
                        if (!candidatePids.Contains(wPid)) return true;
                        if (NativeMethods.GetWindow(hWnd, NativeMethods.GW_OWNER) != IntPtr.Zero) return true;
                        if (NativeMethods.GetWindowTextLength(hWnd) <= 0) return true;
                        var cls = new StringBuilder(64);
                        NativeMethods.GetClassName(hWnd, cls, cls.Capacity);
                        if (string.Equals(cls.ToString(), "Chrome_WidgetWin_1", StringComparison.Ordinal))
                        {
                            hiddenFound = hWnd;
                            hiddenPid = (int)wPid;
                            return false;
                        }
                        return true;
                    }, IntPtr.Zero);
                    if (hiddenFound != IntPtr.Zero)
                    {
                        pid = hiddenPid;
                        return hiddenFound;
                    }
                }
            }
            catch { }
            return IntPtr.Zero;
        }

        private void SyncTrackedHiddenWindowState()
        {
            IntPtr tracked;
            bool wasHidden;
            lock (_t3WindowLock)
            {
                tracked = _hiddenT3Hwnd;
                wasHidden = _t3WindowHidden;
            }
            if (tracked == IntPtr.Zero) return;
            int pid;
            bool valid = IsValidT3WindowHandle(tracked, out pid);
            bool visibleNow = valid && NativeMethods.IsWindowVisible(tracked);
            if (!valid || visibleNow)
            {
                lock (_t3WindowLock)
                {
                    if (_hiddenT3Hwnd == tracked)
                    {
                        _hiddenT3Hwnd = IntPtr.Zero;
                        _hiddenT3Pid = 0;
                        _t3WindowHidden = false;
                    }
                }
                if (wasHidden)
                {
                    ReportT3WindowHiddenAsync(false);
                }
            }
        }

        private bool IsT3CodeUiRunning()
        {
            SyncTrackedHiddenWindowState();
            int pid;
            return FindT3CodeMainWindowHandle(out pid, true) != IntPtr.Zero;
        }

        private bool TryFocusT3CodeWindow()
        {
            int pid;
            IntPtr hwnd = FindT3CodeMainWindowHandle(out pid, true);
            if (hwnd == IntPtr.Zero) return false;
            try
            {
                bool wasHidden = false;
                lock (_t3WindowLock)
                {
                    if (_hiddenT3Hwnd == hwnd || _t3WindowHidden)
                    {
                        wasHidden = true;
                        _hiddenT3Hwnd = IntPtr.Zero;
                        _hiddenT3Pid = 0;
                        _t3WindowHidden = false;
                    }
                }
                if (!NativeMethods.IsWindowVisible(hwnd))
                {
                    NativeMethods.ShowWindow(hwnd, NativeMethods.SW_SHOW);
                }
                if (NativeMethods.IsIconic(hwnd))
                {
                    NativeMethods.ShowWindow(hwnd, NativeMethods.SW_RESTORE);
                }
                NativeMethods.BringWindowToTop(hwnd);
                NativeMethods.SetForegroundWindow(hwnd);
                if (wasHidden)
                {
                    ReportT3WindowHiddenAsync(false);
                    SafeInvoke(delegate
                    {
                        UpdateTrayIndicator();
                        PushHostStateToWebView();
                    });
                }
                return true;
            }
            catch { return false; }
        }

        private void HideT3CodeWindow(bool fromCloseIntercept)
        {
            int pid;
            IntPtr hwnd = FindT3CodeMainWindowHandle(out pid, false);
            if (hwnd == IntPtr.Zero)
            {
                hwnd = FindT3CodeMainWindowHandle(out pid, true);
            }
            if (hwnd == IntPtr.Zero)
            {
                if (!fromCloseIntercept) PushToastToWebView("未检测到运行中的 T3 Code 窗口");
                return;
            }
            try
            {
                lock (_t3WindowLock)
                {
                    _hiddenT3Hwnd = hwnd;
                    _hiddenT3Pid = pid;
                    _t3WindowHidden = true;
                }
                NativeMethods.ShowWindow(hwnd, NativeMethods.SW_HIDE);
                ReportT3WindowHiddenAsync(true);
                SafeInvoke(delegate
                {
                    UpdateTrayIndicator();
                    PushHostStateToWebView();
                    if (fromCloseIntercept && !_shownT3HiddenBalloon && _trayIcon != null)
                    {
                        _shownT3HiddenBalloon = true;
                        try
                        {
                            _balloonMode = "t3-hidden";
                            _trayIcon.ShowBalloonTip(
                                3000,
                                "T3 Code 已隐藏到托盘",
                                "后台会话与 Agent 继续运行；右键托盘或点击此通知可随时恢复窗口",
                                ToolTipIcon.Info
                            );
                        }
                        catch { }
                    }
                });
                if (!fromCloseIntercept) PushToastToWebView("T3 Code 已隐藏到托盘");
            }
            catch { }
        }

        private void ShowAndFocusT3CodeWindow()
        {
            if (TryFocusT3CodeWindow())
            {
                PushToastToWebView("已恢复 T3 Code 窗口");
            }
            else
            {
                LaunchT3Code();
            }
        }

        private void RestoreHiddenT3CodeWindowOnExit()
        {
            IntPtr hwnd = IntPtr.Zero;
            lock (_t3WindowLock)
            {
                hwnd = _hiddenT3Hwnd;
                _hiddenT3Hwnd = IntPtr.Zero;
                _hiddenT3Pid = 0;
                _t3WindowHidden = false;
            }
            if (hwnd == IntPtr.Zero) return;
            try
            {
                int pid;
                if (IsValidT3WindowHandle(hwnd, out pid) && !NativeMethods.IsWindowVisible(hwnd))
                {
                    NativeMethods.ShowWindow(hwnd, NativeMethods.SW_SHOW);
                }
            }
            catch { }
        }

        private void SendCloseToT3CodeWindow()
        {
            int pid;
            IntPtr hwnd = FindT3CodeMainWindowHandle(out pid, true);
            if (hwnd == IntPtr.Zero) return;
            try
            {
                lock (_t3WindowLock)
                {
                    if (_hiddenT3Hwnd == hwnd)
                    {
                        _hiddenT3Hwnd = IntPtr.Zero;
                        _hiddenT3Pid = 0;
                        _t3WindowHidden = false;
                    }
                }
                NativeMethods.PostMessage(hwnd, NativeMethods.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                ReportT3WindowHiddenAsync(false);
                SafeInvoke(delegate
                {
                    UpdateTrayIndicator();
                    PushHostStateToWebView();
                });
            }
            catch { }
        }

        private void QuitT3CodeGracefully()
        {
            PushToastToWebView("正在关闭 T3 Code...");
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (_ownsDaemon && _daemonReady && !string.IsNullOrEmpty(_daemonUrl))
                    {
                        try { HttpPostJson(_daemonUrl + "/api/t3/window-action", "{\"action\":\"allow-close\",\"durationMs\":12000}", 3000); }
                        catch { }
                    }
                    SendCloseToT3CodeWindow();
                }
                catch { }
                Thread.Sleep(700);
                PollStatusAsync();
            });
        }

        private void ReportT3WindowHiddenAsync(bool hidden)
        {
            if (_exiting || !_ownsDaemon || !_daemonReady || string.IsNullOrEmpty(_daemonUrl)) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string body = hidden ? "{\"action\":\"state\",\"hidden\":true}" : "{\"action\":\"state\",\"hidden\":false}";
                    HttpPostJson(_daemonUrl + "/api/t3/window-action", body, 2500);
                }
                catch { }
            });
        }

        private void StartT3WindowEventListener()
        {
            _t3WindowEventThread = new Thread(delegate()
            {
                while (!_exiting)
                {
                    if (!_ownsDaemon || !_daemonReady || string.IsNullOrEmpty(_daemonUrl))
                    {
                        Thread.Sleep(500);
                        continue;
                    }
                    string url = _daemonUrl + "/api/t3/window-events?since=" + _lastT3WindowEventSeq + "&timeout=20000";
                    try
                    {
                        var req = (HttpWebRequest)WebRequest.Create(url);
                        req.AllowAutoRedirect = false;
                        req.Method = "GET";
                        req.Headers["X-T3Tools-Token"] = _authToken;
                        req.Timeout = 25000;
                        req.ReadWriteTimeout = 25000;
                        req.Proxy = null;
                        _activeWindowEventReq = req;
                        Dictionary<string, object> respJson = null;
                        using (var resp = (HttpWebResponse)req.GetResponse())
                        using (var stream = resp.GetResponseStream())
                        using (var reader = new StreamReader(stream, Encoding.UTF8))
                        {
                            respJson = _json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                        }
                        _activeWindowEventReq = null;
                        if (_exiting) break;
                        var data = GetDict(respJson, "data");
                        if (data == null) continue;
                        int seq = GetInt(data, "seq", _lastT3WindowEventSeq);
                        bool timedOut = GetBool(data, "timeout", false);
                        if (!timedOut && seq > _lastT3WindowEventSeq)
                        {
                            _lastT3WindowEventSeq = seq;
                            string act = GetString(data, "action", "");
                            if (act == "hide")
                            {
                                HideT3CodeWindow(true);
                            }
                            else if (act == "show")
                            {
                                ShowAndFocusT3CodeWindow();
                            }
                            else if (act == "quit")
                            {
                                SendCloseToT3CodeWindow();
                            }
                        }
                    }
                    catch (WebException wex)
                    {
                        _activeWindowEventReq = null;
                        if (_exiting) break;
                        int statusCode = 0;
                        try
                        {
                            var httpResp = wex.Response as HttpWebResponse;
                            if (httpResp != null) statusCode = (int)httpResp.StatusCode;
                        }
                        catch { }
                        Thread.Sleep(statusCode == 401 ? 5000 : 800);
                    }
                    catch
                    {
                        _activeWindowEventReq = null;
                        if (_exiting) break;
                        Thread.Sleep(800);
                    }
                }
            });
            _t3WindowEventThread.IsBackground = true;
            _t3WindowEventThread.Start();
        }

        private void PollStatusAsync()
        {
            if (_exiting || Interlocked.Exchange(ref _pollingNow, 1) != 0) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { PollStatusWorker(); }
                finally { Interlocked.Exchange(ref _pollingNow, 0); }
            });
        }

        private void PollStatusWorker()
        {
            if (_exiting) return;
            int generation;
            lock (_daemonStartLock)
            {
                if (_recovering) return;
                generation = _generation;
            }
            bool running = IsT3CodeUiRunning();

            Dictionary<string, object> statusData;
            string nextUrl;
            int nextPid;
            bool healthy = TryProbeRuntimeDaemon(out nextUrl, out nextPid, out statusData);
            lock (_daemonStartLock)
            {
                if (_recovering || _exiting || generation != _generation) return;
                if (healthy)
                {
                    if (_healthMisses >= 5)
                        TrayLog.Event("health restored pid=" + nextPid + " misses=" + _healthMisses +
                            " elapsedMs=" + _probeOutage.ElapsedMilliseconds);
                    _healthMisses = 0;
                    _probeOutage.Reset();
                    if (_healthySince == DateTime.MinValue) _healthySince = DateTime.UtcNow;
                    if ((DateTime.UtcNow - _healthySince).TotalSeconds >= 60) _restartTimes.Clear();
                }
                else
                {
                    _healthySince = DateTime.MinValue;
                    if (++_healthMisses == 1) _probeOutage.Restart();
                    bool liveChild = _ownsDaemon && _daemonProcess != null && !_daemonProcess.HasExited;
                    // An actual exit triggers immediate recovery in proc.Exited. Allow
                    // a live daemon to finish longer imports before the final re-probe.
                    if (liveChild && _healthMisses < 3) return;
                    if (_healthMisses == 5 && liveChild)
                        TrayLog.Event("health delayed pid=" + _daemonPid + ", waiting for recovery");
                    if (_healthMisses >= 5 && (!liveChild || _probeOutage.Elapsed.TotalSeconds >= HealthGraceSeconds)
                        && _retryTimer == null && !_breakerOpen)
                    {
                        TrayLog.Event("health probe failed pid=" + _daemonPid + " misses=" + _healthMisses +
                            " elapsedMs=" + _probeOutage.ElapsedMilliseconds + ", scheduling recovery", true);
                        QueueRecovery(false);
                    }
                }
            }
            if (healthy)
            {
                try
                {
                    var full = GetDict(HttpGetJson(nextUrl + "/api/status", 2500), "data");
                    if (GetInt(full, "pid", 0) == nextPid &&
                        GetString(full, "startedAtMs", "") == GetString(statusData, "startedAtMs", "")) statusData = full;
                }
                catch (Exception ex) { Trace.TraceWarning("status: " + ex.Message); }
            }
            SafeInvoke(delegate
            {
                lock (_daemonStartLock)
                {
                    if (_recovering || generation != _generation) return;
                    ApplyStatus(running, nextUrl, nextPid, statusData);
                }
            });
        }

        private void ApplyStatus(bool running, string nextUrl, int nextPid, Dictionary<string, object> statusData)
        {
            if (_exiting) return;
            bool prevUiRunning = _t3UiRunning;
            _t3UiRunning = running;
            if (statusData != null)
            {
                bool moved = _displayedPid != nextPid || _daemonUrl != nextUrl;
                _displayedPid = nextPid;
                _daemonUrl = nextUrl;
                _daemonPid = nextPid;
                _daemonReady = true;
                _lastDaemonError = "";
                if (moved) _lastT3WindowEventSeq = 0;
                if (moved && _ownsDaemon && (_daemonProcess == null || _daemonProcess.Id != nextPid)) _ownsDaemon = false;
                if (moved && _webView != null)
                {
                    _pageReady = false;
                    _webView.Navigate(nextUrl + "/?desktop=1");
                }
            }
            else
            {
                _daemonReady = false;
                _cdpConnected = false;
                if (string.IsNullOrEmpty(_lastDaemonError)) _lastDaemonError = "后台服务未就绪";
            }

            if (statusData != null && statusData.ContainsKey("cdp"))
            {
                _daemonVersion = GetString(statusData, "version", _daemonVersion);
                _daemonPid = GetInt(statusData, "pid", _daemonPid);
                ReadAlerts(statusData);
                ReadAppUpdate(statusData);
                var cdp = GetDict(statusData, "cdp");
                if (cdp != null)
                {
                    bool prevConnected = _cdpConnected;
                    _cdpConnected = GetBool(cdp, "connected", false);
                    _cdpTargets = GetInt(cdp, "attachedTargets", 0);
                    _cdpPort = GetInt(cdp, "devToolsPort", 0);
                    if (cdp.ContainsKey("enabled"))
                    {
                        _autoAttach = GetBool(cdp, "enabled", _autoAttach);
                    }
                    if (!prevConnected && _cdpConnected && !_wasAttachedOnce)
                    {
                        _wasAttachedOnce = true;
                        SafeInvoke(delegate
                        {
                            if (!this.Visible && _trayIcon != null)
                            {
                                try
                                {
                                    _balloonMode = "default";
                                    _trayIcon.ShowBalloonTip(
                                        2200,
                                        "T3Tools 已自动吸附到 T3 Code",
                                        string.Format("已挂载到 {0} 个 T3 Code 窗口（端口 {1}）", Math.Max(1, _cdpTargets), _cdpPort),
                                        ToolTipIcon.Info
                                    );
                                }
                                catch { }
                            }
                        });
                    }
                }

                var settings = GetDict(statusData, "settings");
                if (settings != null)
                {
                    _autoAttach = GetBool(settings, "autoAttachT3", _autoAttach);
                    _launchT3OnStartup = GetBool(settings, "launchT3OnStartup", _launchT3OnStartup);
                    _minimizeToTray = GetBool(settings, "minimizeToTray", _minimizeToTray);
                    _closeT3ToTray = GetBool(settings, "closeT3ToTray", _closeT3ToTray);
                    _startMinimizedToTray = GetBool(settings, "startMinimizedToTray", _startMinimizedToTray);
                    _autoPatchLauncher = GetBool(settings, "autoPatchLauncher", _autoPatchLauncher);
                    if (settings.ContainsKey("theme"))
                    {
                        string daemonTheme = GetString(settings, "theme", "");
                        if (string.Equals(daemonTheme, "light", StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(daemonTheme, "dark", StringComparison.OrdinalIgnoreCase))
                        {
                            bool daemonDark = !string.Equals(daemonTheme, "light", StringComparison.OrdinalIgnoreCase);
                            if (daemonDark != _darkTheme && (DateTime.UtcNow - _lastLocalThemeChangeUtc).TotalSeconds > 3)
                            {
                                SafeInvoke(delegate { ApplyWindowTheme(daemonDark); });
                            }
                        }
                    }
                }
            }

            UpdateTrayIndicator();
            if (this.Visible && _daemonReady && !_webViewStarted) EnsureWebViewInitialized();
            if (this.Visible || prevUiRunning != _t3UiRunning) PushHostStateToWebView();
        }

        private void ReadAlerts(Dictionary<string, object> status)
        {
            var alerts = GetDict(status, "alerts");
            if (alerts == null) return;
            int seq = GetInt(alerts, "latestSeq", 0);
            int previous = _lastNotifiedAlertSeq;
            _lastNotifiedAlertSeq = seq;
            int pid = GetInt(status, "pid", 0);
            if (_alertPid != pid || previous < 0) { _alertPid = pid; return; }
            if (seq <= previous) return;
            var cfg = GetDict(GetDict(status, "settings"), "alertConfig");
            if (!GetBool(cfg,"enabled",true) || !GetBool(cfg,"desktopNotification",true) || GetString(cfg,"mode","smart") == "quiet") return;
            object entries;
            var recent = alerts.TryGetValue("recentAlerts",out entries) ? entries as System.Collections.IList : null;
            if (recent == null)
            {
                NotifyModelError(GetDict(alerts,"latestAlert"));
                return;
            }
            for (int i = recent.Count - 1; i >= 0; i--)
            {
                var alert = recent[i] as Dictionary<string,object>;
                if (GetInt(alert,"seq",0) > previous) NotifyModelError(alert);
            }
        }

        private void NotifyModelError(Dictionary<string,object> alert)
        {
            if (!GetBool(alert,"desktopNotify",false)) return;
            string title = GetString(alert,"modelId","模型") + " · " + GetString(alert,"errorLabel","请求失败");
            string body = GetString(alert,"t3ThreadTitle","模型告警") + " · " + GetInt(alert,"countInWindow",1) + " 次";
            var icon = GetString(alert,"severity","warning") == "high" ? ToolTipIcon.Error : ToolTipIcon.Warning;
            SafeInvoke(delegate
            {
                if (_trayIcon == null) return;
                _balloonMode = "errors";
                _trayIcon.ShowBalloonTip(5000,title,body,icon);
            });
        }

        private void ReadAppUpdate(Dictionary<string, object> status)
        {
            var upd = GetDict(status, "appUpdate");
            if (upd == null) return;

            _updateHasNew = GetBool(upd, "hasUpdate", false);
            _updateCanAuto = GetBool(upd, "canAutoUpdate", false);
            _updateIsSkipped = GetBool(upd, "isSkipped", false);
            _updateLatestVersion = GetString(upd, "latestVersion", "");
            _updateStatus = GetString(upd, "status", "idle");
            _updateProgress = GetInt(upd, "progressPercent", 0);
            _updateDownloadSize = GetLong(upd, "downloadSize", 0);
            _updateReleaseUrl = GetString(upd, "releaseUrl", "");
            _updateStagedZip = GetString(upd, "stagedZipPath", "");
            _updateStagedSha = GetString(upd, "stagedSha256", "");
            _updateStagedVersion = GetString(upd, "stagedVersion", "");
            _updateInstallDir = GetString(upd, "installDir", "");
            long applyReqAt = GetLong(upd, "applyRequestedAtMs", 0);

            var justUpd = GetDict(upd, "justUpdated");
            if (justUpd != null)
            {
                string toVer = GetString(justUpd, "toVersion", "");
                if (!string.IsNullOrEmpty(toVer) && _lastJustUpdatedVersion != toVer)
                {
                    _lastJustUpdatedVersion = toVer;
                    SafeInvoke(delegate
                    {
                        PushToastToWebView("已更新至 T3Tools v" + toVer);
                        if (_trayIcon != null)
                        {
                            try
                            {
                                _balloonMode = "default";
                                _trayIcon.ShowBalloonTip(
                                    4000,
                                    "T3Tools 已更新至 v" + toVer,
                                    "新版本已自动安装并启动完成。",
                                    ToolTipIcon.Info
                                );
                            }
                            catch { }
                        }
                    });
                }
            }

            string updateErr = GetString(upd, "lastError", "");
            if (_updateStatus == "error" && !string.IsNullOrEmpty(updateErr) &&
                updateErr.StartsWith("上次更新回滚", StringComparison.Ordinal) &&
                _lastNotifiedUpdateError != updateErr)
            {
                _lastNotifiedUpdateError = updateErr;
                string errText = updateErr;
                SafeInvoke(delegate
                {
                    PushToastToWebView(errText);
                    if (_trayIcon != null)
                    {
                        try
                        {
                            _balloonMode = "update";
                            string body = errText.Length > 180 ? errText.Substring(0, 180) + "..." : errText;
                            _trayIcon.ShowBalloonTip(
                                8000,
                                "T3Tools 自动更新失败，已回滚至 v" + _daemonVersion,
                                body,
                                ToolTipIcon.Warning
                            );
                        }
                        catch { }
                    }
                });
            }

            if (_updateHasNew && !_updateIsSkipped && !string.IsNullOrEmpty(_updateLatestVersion) &&
                _updateStatus == "available" && _lastNotifiedUpdateVersion != _updateLatestVersion)
            {
                _lastNotifiedUpdateVersion = _updateLatestVersion;
                string ver = _updateLatestVersion;
                bool canAuto = _updateCanAuto;
                string sizeHint = _updateDownloadSize > 0 ? FormatByteSize(_updateDownloadSize) : "";
                SafeInvoke(delegate
                {
                    if (_trayIcon == null) return;
                    try
                    {
                        _balloonMode = "update";
                        string body = canAuto
                            ? (string.IsNullOrEmpty(sizeHint) ? "点击立即自动更新并重启" : string.Format("点击立即自动更新并重启（{0}）", sizeHint))
                            : "点击前往查看更新并下载安装包";
                        _trayIcon.ShowBalloonTip(7000, "发现 T3Tools 新版本 v" + ver, body, ToolTipIcon.Info);
                    }
                    catch { }
                });
            }

            if (_updateStatus == "ready" && applyReqAt > 0 && !_updateSwapLaunched &&
                !string.IsNullOrEmpty(_updateStagedZip) && !string.IsNullOrEmpty(_updateStagedSha) &&
                !string.IsNullOrEmpty(_updateInstallDir))
            {
                _updateSwapLaunched = true;
                string zipPath = _updateStagedZip;
                string sha = _updateStagedSha;
                string dstDir = _updateInstallDir;
                string fromVer = _daemonVersion;
                string toVer = string.IsNullOrEmpty(_updateStagedVersion) ? _updateLatestVersion : _updateStagedVersion;
                SafeInvoke(delegate
                {
                    LaunchNativeUpdaterAndExit(zipPath, sha, dstDir, fromVer, toVer);
                });
            }
        }

        private static string FormatByteSize(long bytes)
        {
            if (bytes <= 0) return "";
            if (bytes < 1024 * 1024) return string.Format("{0:0} KB", Math.Max(1.0, bytes / 1024.0));
            return string.Format("{0:0.0} MB", bytes / (1024.0 * 1024.0));
        }

        private void OpenAllowedExternalUrl(string url)
        {
            if (string.IsNullOrEmpty(url)) return;
            try
            {
                Uri u;
                if (!Uri.TryCreate(url, UriKind.Absolute, out u)) return;
                if (!string.Equals(u.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return;
                if (!string.Equals(u.Host, "github.com", StringComparison.OrdinalIgnoreCase)) return;
                string path = u.AbsolutePath ?? "";
                if (!string.Equals(path, "/LionKo/t3tools", StringComparison.OrdinalIgnoreCase) &&
                    !path.StartsWith("/LionKo/t3tools/", StringComparison.OrdinalIgnoreCase)) return;
                Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
            }
            catch { }
        }

        private void TriggerAppUpdateCheck()
        {
            PushToastToWebView("正在检查 T3Tools 更新...");
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    var resp = HttpPostJson(_daemonUrl + "/api/app-update/check", "{}", 15000);
                    var data = GetDict(resp, "data");
                    bool hasUpd = GetBool(data, "hasUpdate", false);
                    string ver = GetString(data, "latestVersion", "");
                    string err = GetString(data, "lastError", "");
                    if (!string.IsNullOrEmpty(err))
                    {
                        PushToastToWebView("检查更新失败: " + err);
                    }
                    else if (hasUpd && !string.IsNullOrEmpty(ver))
                    {
                        PushToastToWebView("发现新版本 v" + ver);
                    }
                    else
                    {
                        PushToastToWebView("当前已是最新版本 v" + _daemonVersion);
                    }
                }
                catch (Exception ex)
                {
                    PushToastToWebView("检查更新失败: " + ex.Message);
                }
                PollStatusAsync();
            });
        }

        private void TriggerAppUpdateInstall()
        {
            PushToastToWebView("正在下载并校验 T3Tools 更新...");
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    var resp = HttpPostJson(_daemonUrl + "/api/app-update/install", "{}", 20000);
                    var data = GetDict(resp, "data");
                    bool ok = GetBool(data, "ok", true);
                    string err = GetString(data, "error", "");
                    if (!ok && !string.IsNullOrEmpty(err))
                    {
                        PushToastToWebView(err);
                    }
                }
                catch (Exception ex)
                {
                    PushToastToWebView("启动更新失败: " + ex.Message);
                }
                PollStatusAsync();
            });
        }

        private void LaunchNativeUpdaterAndExit(string zipPath, string sha256, string installDir, string fromVer, string toVer)
        {
            if (_exiting) return;
            try
            {
                string selfExe = Path.GetFullPath(Application.ExecutablePath);
                string selfDir = NativeAppUpdater.NormalizeDirPath(Path.GetDirectoryName(selfExe) ?? "");
                string targetDir = NativeAppUpdater.NormalizeDirPath(installDir);
                string fullZip = Path.GetFullPath(zipPath);
                string expectedStaging = Path.Combine(selfDir, "_staging") + Path.DirectorySeparatorChar;

                if (!string.Equals(selfDir, targetDir, StringComparison.OrdinalIgnoreCase) ||
                    !fullZip.StartsWith(expectedStaging, StringComparison.OrdinalIgnoreCase) ||
                    !File.Exists(fullZip))
                {
                    _updateSwapLaunched = false;
                    PushToastToWebView("更新校验失败：安装目录或暂存包路径不匹配");
                    TrayLog.Event("refused update swap due to path mismatch", true);
                    return;
                }

                string tempDir = Path.Combine(Path.GetTempPath(), "T3Tools-Updater");
                Directory.CreateDirectory(tempDir);
                string tempUpdater = Path.Combine(tempDir, string.Format("T3Tools-updater-{0}-{1}.exe", Process.GetCurrentProcess().Id, Guid.NewGuid().ToString("N").Substring(0, 8)));
                File.Copy(selfExe, tempUpdater, true);

                var argList = new List<string>
                {
                    "--apply-update",
                    "--pid", Process.GetCurrentProcess().Id.ToString(),
                    "--zip", QuoteArg(fullZip),
                    "--sha256", QuoteArg(sha256),
                    "--dst", QuoteArg(selfDir),
                    "--from-version", QuoteArg(fromVer ?? ""),
                    "--to-version", QuoteArg(toVer ?? "")
                };
                if (!this.Visible) argList.Add("--tray");

                var psi = new ProcessStartInfo();
                psi.FileName = tempUpdater;
                psi.Arguments = string.Join(" ", argList.ToArray());
                psi.WorkingDirectory = Path.GetTempPath();
                psi.UseShellExecute = false;
                Process.Start(psi);

                TrayLog.Event("launched native updater to " + toVer + ", exiting tray");
                ExitApplication();
            }
            catch (Exception ex)
            {
                _updateSwapLaunched = false;
                TrayLog.Event("launch native updater failed: " + ex, true);
                PushToastToWebView("启动更新器失败: " + ex.Message);
            }
        }

        private static string QuoteArg(string val)
        {
            string s = val ?? "";
            var sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private void UpdateTrayIndicator()
        {
            if (this.IsDisposed) return;

            TrayBadgeState nextBadge;
            string trayTooltip;

            if (!string.IsNullOrEmpty(_lastDaemonError))
            {
                nextBadge = TrayBadgeState.Paused;
                trayTooltip = "T3Tools - " + _lastDaemonError;
            }
            else if (!_autoAttach)
            {
                nextBadge = TrayBadgeState.Paused;
                trayTooltip = "T3Tools - 自动吸附已暂停";
            }
            else if (_cdpConnected)
            {
                nextBadge = TrayBadgeState.Attached;
                trayTooltip = _t3WindowHidden
                    ? "T3Tools - 已吸附 · T3 Code 托盘运行中"
                    : string.Format("T3Tools - 已吸附到 T3 Code ({0} 窗口)", Math.Max(1, _cdpTargets));
            }
            else if (_t3UiRunning)
            {
                nextBadge = TrayBadgeState.NeedsRestart;
                trayTooltip = _t3WindowHidden
                    ? "T3Tools - T3 Code 托盘隐藏中（右键可恢复）"
                    : "T3Tools - T3 Code 未开调试端口（右键可重启吸附）";
            }
            else
            {
                nextBadge = TrayBadgeState.Waiting;
                trayTooltip = "T3Tools - 等待 T3 Code 启动";
            }

            this.Text = "T3Tools v" + _daemonVersion;

            if (_trayIcon != null)
            {
                _trayIcon.Text = trayTooltip.Length > 63 ? trayTooltip.Substring(0, 63) : trayTooltip;
                if (nextBadge != _currentBadge)
                {
                    _currentBadge = nextBadge;
                    Icon oldTray = _trayIcon.Icon;
                    Icon oldForm = this.Icon;
                    _trayIcon.Icon = TrayIconFactory.CreateStatusIcon(nextBadge, 32);
                    this.Icon = TrayIconFactory.CreateStatusIcon(nextBadge, 32);
                    if (oldTray != null) oldTray.Dispose();
                    if (oldForm != null) oldForm.Dispose();
                }
            }
        }

        private void TryAutoLaunchT3OnStartupAsync()
        {
            if (_exiting || _skipStartupLaunchT3 || !_launchT3OnStartup) return;
            if (Interlocked.Exchange(ref _startupLaunchT3Attempted, 1) != 0) return;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (_exiting) return;
                    if (IsT3CodeUiRunning())
                    {
                        TrayLog.Event("startup auto-launch skipped: T3 Code already running");
                        return;
                    }
                    bool owns;
                    string url;
                    lock (_daemonStartLock)
                    {
                        owns = _ownsDaemon;
                        url = _daemonUrl;
                    }
                    if (!owns || string.IsNullOrEmpty(url))
                    {
                        HandleExternalDaemonActionFallback("/api/t3/launch", "--only-if-not-running");
                        TrayLog.Event("startup auto-launch invoked via CLI fallback");
                    }
                    else
                    {
                        var resp = HttpPostJson(url + "/api/t3/launch", "{\"onlyIfNotRunning\":true}", 15000);
                        var data = GetDict(resp, "data");
                        string act = GetString(data, "action", "");
                        TrayLog.Event("startup auto-launch result action=" + act);
                        if (act == "launched")
                        {
                            PushToastToWebView("已随 T3Tools 启动 T3 Code，正在等待自动吸附...");
                        }
                    }
                }
                catch (WebException wex)
                {
                    var errBody = ReadWebExceptionJson(wex);
                    string errMsg = GetString(errBody, "error", wex.Message);
                    TrayLog.Event("startup auto-launch skipped: " + errMsg, false);
                }
                catch (Exception ex)
                {
                    TrayLog.Event("startup auto-launch failed: " + ex.Message, true);
                }
                if (!_exiting)
                {
                    Thread.Sleep(700);
                    PollStatusAsync();
                }
            });
        }

        private void FocusOrLaunchT3Code()
        {
            if (TryFocusT3CodeWindow())
            {
                PushToastToWebView("已切换到 T3 Code");
                return;
            }
            LaunchT3Code();
        }

        private void LaunchT3Code()
        {
            if (TryFocusT3CodeWindow())
            {
                if (_cdpConnected || !_autoAttach)
                {
                    PushToastToWebView("已切换到 T3 Code");
                    return;
                }
                ConfirmAndRelaunchT3();
                return;
            }
            PushToastToWebView("正在以吸附模式启动 T3 Code...");
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (!_ownsDaemon)
                    {
                        HandleExternalDaemonActionFallback("/api/t3/launch");
                        PushToastToWebView("已启动 T3 Code，正在等待自动吸附...");
                    }
                    else
                    {
                        var resp = HttpPostJson(_daemonUrl + "/api/t3/launch", "{}", 15000);
                        var data = GetDict(resp, "data");
                        string act = GetString(data, "action", "launched");
                        PushToastToWebView(act == "focused" ? "已切换到 T3 Code" : "已启动 T3 Code，正在等待自动吸附...");
                    }
                }
                catch (WebException wex)
                {
                    var errBody = ReadWebExceptionJson(wex);
                    string code = GetString(errBody, "code", "");
                    string errMsg = GetString(errBody, "error", wex.Message);
                    if (code == "needs_restart")
                    {
                        SafeInvoke(delegate { ConfirmAndRelaunchT3(); });
                        return;
                    }
                    NotifyLaunchError(errMsg);
                }
                catch (Exception ex)
                {
                    NotifyLaunchError(ex.Message);
                }
                Thread.Sleep(700);
                PollStatusAsync();
                SafeInvoke(delegate { if (_webView != null && _webView.IsReady) _webView.PostJson("{\"type\":\"refresh\"}"); });
            });
        }

        private void NotifyLaunchError(string errMsg)
        {
            string msg = string.IsNullOrEmpty(errMsg) ? "启动 T3 Code 失败" : errMsg;
            PushToastToWebView("启动失败: " + msg);
            SafeInvoke(delegate
            {
                if (!this.Visible && _trayIcon != null)
                {
                    try
                    {
                        _balloonMode = "settings";
                        _trayIcon.ShowBalloonTip(4000, "启动 T3 Code 失败", msg, ToolTipIcon.Warning);
                    }
                    catch { }
                }
            });
        }

        private void PickT3Executable()
        {
            try
            {
                using (var dlg = new OpenFileDialog())
                {
                    dlg.Title = "选择 T3 Code 可执行文件";
                    dlg.Filter = "T3 Code 可执行文件 (*.exe)|*.exe";
                    dlg.CheckFileExists = true;
                    dlg.Multiselect = false;
                    string defaultDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\t3code");
                    if (Directory.Exists(defaultDir)) dlg.InitialDirectory = defaultDir;
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.FileName))
                    {
                        var payload = new Dictionary<string, object>();
                        payload["type"] = "t3ExePicked";
                        payload["path"] = dlg.FileName;
                        string json = _json.Serialize(payload);
                        if (_webView != null && _webView.IsReady) _webView.PostJson(json);
                    }
                }
            }
            catch (Exception ex)
            {
                PushToastToWebView("选择文件失败: " + ex.Message);
            }
        }

        private Dictionary<string, object> ReadWebExceptionJson(WebException wex)
        {
            try
            {
                if (wex == null || wex.Response == null) return null;
                using (var stream = wex.Response.GetResponseStream())
                {
                    if (stream == null) return null;
                    using (var reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        return _json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                    }
                }
            }
            catch { return null; }
        }

        private void ConfirmAndRelaunchT3()
        {
            var confirm = MessageBox.Show(
                "检测到 T3 Code 正在运行但未开启调试端口。\n\n将优雅关闭当前 T3 Code 主窗口并立即以吸附模式重新启动（不会丢失已保存会话），是否继续？",
                "重启 T3 Code 并吸附",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (confirm != DialogResult.Yes) return;
            PostDaemonActionAsync("/api/t3/relaunch", "{}", "正在重启 T3 Code 并等待自动吸附...");
        }

        private void PostDaemonActionAsync(string path, string jsonBody, string toastText)
        {
            PushToastToWebView(toastText);
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (!_ownsDaemon)
                    {
                        HandleExternalDaemonActionFallback(path);
                    }
                    else
                    {
                        HttpPostJson(_daemonUrl + path, jsonBody, 12000);
                    }
                }
                catch (Exception ex)
                {
                    PushToastToWebView("操作失败: " + ex.Message);
                }
                Thread.Sleep(500);
                PollStatusAsync();
                SafeInvoke(delegate { if (_webView != null && _webView.IsReady) _webView.PostJson("{\"type\":\"refresh\"}"); });
            });
        }

        private void HandleExternalDaemonActionFallback(string path, string extraArg = "")
        {
            string nodeExe;
            string cliPath = ResolveCliPath(out nodeExe);
            if (string.IsNullOrEmpty(cliPath)) return;
            string cmd = null;
            if (path == "/api/t3/launch") cmd = "launch";
            else if (path == "/api/t3/relaunch") cmd = "relaunch-t3";
            else if (path == "/api/launcher/patch-debug") cmd = "patch-debug";
            if (cmd == null) return;

            Directory.CreateDirectory(_pluginDataDir);
            string argLine = string.IsNullOrEmpty(extraArg)
                ? string.Format("\"{0}\" {1}", cliPath, cmd)
                : string.Format("\"{0}\" {1} {2}", cliPath, cmd, extraArg);
            var psi = new ProcessStartInfo(nodeExe, argLine);
            psi.WorkingDirectory = _pluginDataDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            using (var p = Process.Start(psi))
            {
                if (p == null || !p.WaitForExit(15000) || p.ExitCode != 0)
                    throw new InvalidOperationException("后台启动命令失败或超时");
            }
        }

        private void OpenDashboardInBrowser()
        {
            try { Process.Start(new ProcessStartInfo(_daemonUrl) { UseShellExecute = true }); }
            catch { }
        }

        private static bool ReadAutoStartEnabled()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(AutoStartRegPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(AutoStartValueName);
                    return val != null && !string.IsNullOrEmpty(val.ToString());
                }
            }
            catch { return false; }
        }

        private static bool WriteAutoStartEnabled(bool enabled)
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(AutoStartRegPath, true) ?? Registry.CurrentUser.CreateSubKey(AutoStartRegPath))
                {
                    if (key == null) return false;
                    if (enabled)
                    {
                        string exe = Application.ExecutablePath;
                        key.SetValue(AutoStartValueName, string.Format("\"{0}\" --tray", exe));
                    }
                    else
                    {
                        key.DeleteValue(AutoStartValueName, false);
                    }
                    return true;
                }
            }
            catch { return false; }
        }

        private void RestartApplication()
        {
            if (_exiting) return;
            Program.RestartRequested = true;
            Program.RestartStartInTray = !this.Visible;
            ExitApplication();
        }

        private void ExitApplication()
        {
            if (_exiting) return;
            _exiting = true;
            CleanupBeforeExit();
            Application.Exit();
        }

        private bool _cleanedUp;
        private void CleanupBeforeExit()
        {
            if (_cleanedUp) return;
            lock (_daemonStartLock)
            {
                _exiting = true;
                if (_retryTimer != null) _retryTimer.Dispose();
                _retryTimer = null;
            }
            _cleanedUp = true;

            try { SystemEvents.SessionEnding -= OnSessionEnding; } catch { }
            try { DismissActiveTrayMenu(); } catch { }
            try
            {
                var pendingReq = _activeWindowEventReq;
                _activeWindowEventReq = null;
                if (pendingReq != null) pendingReq.Abort();
            }
            catch { }
            try
            {
                if (_ownsDaemon && _daemonReady && !string.IsNullOrEmpty(_daemonUrl))
                {
                    HttpPostJson(_daemonUrl + "/api/t3/window-action", "{\"action\":\"unregister\"}", 400);
                }
            }
            catch { }
            RestoreHiddenT3CodeWindowOnExit();
            try { if (_pollTimer != null) _pollTimer.Dispose(); } catch { }
            try { if (_idleMemTimer != null) _idleMemTimer.Dispose(); } catch { }
            try
            {
                _ipcStopEvent.Set();
                if (_ipcThread == null || _ipcThread.Join(1000)) _ipcStopEvent.Dispose();
            }
            catch { }

            try
            {
                if (_webView != null)
                {
                    _webView.Dispose();
                    _webView = null;
                }
            }
            catch { }

            if (_trayIcon != null)
            {
                try
                {
                    _trayIcon.Visible = false;
                    Icon trayImage = _trayIcon.Icon;
                    _trayIcon.Icon = null;
                    _trayIcon.Dispose();
                    if (trayImage != null) trayImage.Dispose();
                }
                catch { }
                _trayIcon = null;
            }

            Icon windowImage = this.Icon;
            this.Icon = null;
            if (windowImage != null) windowImage.Dispose();

            lock (_daemonStartLock)
            {
                try { StopChild("tray exit", true); }
                catch (Exception ex) { TrayLog.Event("shutdown failed: " + ex, true); }
            }
            try { _childJob.Dispose(); } catch { }
        }

        private Dictionary<string, object> HttpGetJson(string url, int timeoutMs, string connectionGroup = null)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            // Keep health probes independent of the long-lived window event connection.
            if (connectionGroup != null) req.ConnectionGroupName = connectionGroup;
            req.AllowAutoRedirect = false;
            req.Method = "GET";
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var stream = resp.GetResponseStream())
            using (var reader = new StreamReader(stream, Encoding.UTF8))
            {
                return _json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
            }
        }

        private Dictionary<string, object> HttpPostJson(string url, string jsonBody, int timeoutMs)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.AllowAutoRedirect = false;
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Headers["X-T3Tools-Token"] = _authToken;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null;
            byte[] payload = Encoding.UTF8.GetBytes(jsonBody ?? "{}");
            req.ContentLength = payload.Length;
            using (var reqStream = req.GetRequestStream())
            {
                reqStream.Write(payload, 0, payload.Length);
            }
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var stream = resp.GetResponseStream())
            using (var reader = new StreamReader(stream, Encoding.UTF8))
            {
                return _json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
            }
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> d, string key)
        {
            if (d == null || !d.ContainsKey(key)) return null;
            return d[key] as Dictionary<string, object>;
        }

        private static string GetString(Dictionary<string, object> d, string key, string fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            return Convert.ToString(d[key]);
        }

        private static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            try { return Convert.ToBoolean(d[key]); } catch { return fallback; }
        }

        private static int GetInt(Dictionary<string, object> d, string key, int fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            try { return Convert.ToInt32(d[key]); } catch { return fallback; }
        }

        private static long GetLong(Dictionary<string, object> d, string key, long fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            try { return Convert.ToInt64(d[key]); } catch { return fallback; }
        }
    }

    internal static class NativeAppUpdater
    {
        private const int MaxZipEntries = 2000;
        private const long MaxUncompressedBytes = 256L * 1024L * 1024L;
        private const string InnoUninstallRegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\{7D5B3E61-4E6D-49F2-B4B6-7A06A8E4101C}_is1";

        public static string NormalizeDirPath(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string full = Path.GetFullPath(raw);
            string root = Path.GetPathRoot(full) ?? "";
            if (string.Equals(full, root, StringComparison.OrdinalIgnoreCase)) return full;
            return full.TrimEnd('\\', '/');
        }

        private static string EnsureTrailingSep(string dir)
        {
            string norm = NormalizeDirPath(dir);
            if (string.IsNullOrEmpty(norm)) return "";
            return norm.EndsWith("\\", StringComparison.Ordinal) ? norm : norm + "\\";
        }

        private static string GetPluginDataDir()
        {
            string overrideDir = Environment.GetEnvironmentVariable("T3TOOLS_DIR");
            if (!string.IsNullOrEmpty(overrideDir)) return overrideDir;
            string home = Environment.GetEnvironmentVariable("USERPROFILE");
            if (string.IsNullOrEmpty(home)) home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return Path.Combine(home, ".t3tools");
        }

        private static void Log(string msg)
        {
            try
            {
                string dir = GetPluginDataDir();
                Directory.CreateDirectory(dir);
                File.AppendAllText(
                    Path.Combine(dir, "update.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + msg + Environment.NewLine,
                    new UTF8Encoding(false)
                );
            }
            catch { }
        }

        private static string ComputeSha256Hex(string text)
        {
            using (var sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(text ?? ""));
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static string ComputeStreamSha256(Stream stream)
        {
            using (var sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(stream);
                var sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static void WaitForProcessExit(int pid, int timeoutMs)
        {
            if (pid <= 0) return;
            try
            {
                using (var proc = Process.GetProcessById(pid))
                {
                    if (!proc.HasExited) proc.WaitForExit(timeoutMs);
                }
            }
            catch { }
        }

        private static void StopLingeringProcessesUnder(string installDir)
        {
            string prefix = EnsureTrailingSep(installDir);
            int myPid = Process.GetCurrentProcess().Id;
            foreach (string name in new[] { "T3Tools", "node" })
            {
                try
                {
                    foreach (var p in Process.GetProcessesByName(name))
                    {
                        try
                        {
                            if (p.Id == myPid || p.HasExited) continue;
                            string path = p.MainModule != null ? p.MainModule.FileName : "";
                            if (!string.IsNullOrEmpty(path) &&
                                Path.GetFullPath(path).StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                            {
                                p.Kill();
                                p.WaitForExit(4000);
                            }
                        }
                        catch { }
                        finally { p.Dispose(); }
                    }
                }
                catch { }
            }
        }

        /**
         * Single-handle verification & extraction: verifies SHA-256 on the exact open FileStream
         * and extracts from that same handle (eliminates TOCTOU) with Zip Slip and size guards.
         */
        private static void VerifyAndExtractZipSingleHandle(string zipPath, string expectedSha, string destDir)
        {
            if (!File.Exists(zipPath)) throw new FileNotFoundException("更新包不存在", zipPath);
            Directory.CreateDirectory(destDir);
            string fullDest = EnsureTrailingSep(destDir);

            using (var fs = new FileStream(zipPath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                string actualSha = ComputeStreamSha256(fs);
                if (!string.Equals(actualSha, (expectedSha ?? "").Trim(), StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException("SHA-256 校验失败");
                }
                fs.Position = 0;
                using (var archive = new ZipArchive(fs, ZipArchiveMode.Read, true))
                {
                    if (archive.Entries.Count > MaxZipEntries)
                    {
                        throw new InvalidOperationException("更新包内文件数量超出安全上限");
                    }
                    long totalBytes = 0;
                    foreach (var entry in archive.Entries)
                    {
                        string raw = entry.FullName ?? "";
                        if (string.IsNullOrEmpty(raw)) continue;
                        if (raw.IndexOf(':') >= 0 || raw.StartsWith("/") || raw.StartsWith("\\"))
                        {
                            throw new InvalidOperationException("更新包包含非法路径: " + raw);
                        }
                        string rel = raw.Replace('/', Path.DirectorySeparatorChar);
                        string targetPath = Path.GetFullPath(Path.Combine(destDir, rel));
                        if (!targetPath.StartsWith(fullDest, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException("更新包包含越界路径: " + raw);
                        }
                        if (rel.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal))
                        {
                            Directory.CreateDirectory(targetPath);
                            continue;
                        }

                        totalBytes += Math.Max(0L, entry.Length);
                        if (totalBytes > MaxUncompressedBytes)
                        {
                            throw new InvalidOperationException("更新包解压体积超出安全上限");
                        }
                        string parent = Path.GetDirectoryName(targetPath);
                        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                        using (var entryStream = entry.Open())
                        using (var outFs = new FileStream(targetPath, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            byte[] buffer = new byte[65536];
                            int read;
                            long entryWritten = 0;
                            while ((read = entryStream.Read(buffer, 0, buffer.Length)) > 0)
                            {
                                entryWritten += read;
                                if (entryWritten > MaxUncompressedBytes)
                                {
                                    throw new InvalidOperationException("更新包单文件解压体积超出安全上限");
                                }
                                outFs.Write(buffer, 0, read);
                            }
                        }
                    }
                }
            }
        }

        private static void MoveWithRetry(string src, string dst, bool isDir)
        {
            Exception lastErr = null;
            for (int i = 0; i < 20; i++)
            {
                try
                {
                    if (isDir)
                    {
                        if (Directory.Exists(dst)) Directory.Delete(dst, true);
                        Directory.Move(src, dst);
                    }
                    else
                    {
                        if (File.Exists(dst)) File.Delete(dst);
                        File.Move(src, dst);
                    }
                    return;
                }
                catch (Exception ex)
                {
                    lastErr = ex;
                    Thread.Sleep(250);
                }
            }
            string detail = lastErr != null ? lastErr.Message : "未知错误";
            throw new IOException(string.Format("无法移动 {0} -> {1}：{2}", src, dst, detail), lastErr);
        }

        private static void DeleteQuiet(string path, bool isDir)
        {
            try
            {
                if (isDir)
                {
                    if (Directory.Exists(path)) Directory.Delete(path, true);
                }
                else
                {
                    if (File.Exists(path)) File.Delete(path);
                }
            }
            catch { }
        }

        private static string PreserveInstallMode(string oldReleasePath, string newReleasePath)
        {
            try
            {
                if (!File.Exists(oldReleasePath) || !File.Exists(newReleasePath)) return null;
                var ser = new JavaScriptSerializer();
                var oldObj = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(oldReleasePath, Encoding.UTF8));
                var newObj = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(newReleasePath, Encoding.UTF8));
                if (oldObj != null && newObj != null && oldObj.ContainsKey("installMode"))
                {
                    string mode = Convert.ToString(oldObj["installMode"]);
                    if (mode == "portable" || mode == "installed")
                    {
                        newObj["installMode"] = mode;
                        File.WriteAllText(newReleasePath, ser.Serialize(newObj), new UTF8Encoding(false));
                        return mode;
                    }
                }
            }
            catch { }
            return null;
        }

        private static void UpdateInnoDisplayVersionIfMatched(string installDir, string toVer)
        {
            if (string.IsNullOrEmpty(toVer)) return;
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(InnoUninstallRegPath, true))
                {
                    if (key == null) return;
                    string loc = Convert.ToString(key.GetValue("InstallLocation") ?? "");
                    if (!string.IsNullOrEmpty(loc) &&
                        string.Equals(NormalizeDirPath(loc), NormalizeDirPath(installDir), StringComparison.OrdinalIgnoreCase))
                    {
                        key.SetValue("DisplayVersion", toVer);
                    }
                }
            }
            catch { }
        }

        private static void WriteMarkerJson(string fileName, Dictionary<string, object> payload)
        {
            try
            {
                string dir = GetPluginDataDir();
                Directory.CreateDirectory(dir);
                var ser = new JavaScriptSerializer();
                File.WriteAllText(Path.Combine(dir, fileName), ser.Serialize(payload), new UTF8Encoding(false));
            }
            catch { }
        }

        private static void SaveTransaction(string txPath, List<Tuple<string, string, bool>> backups)
        {
            try
            {
                var ser = new JavaScriptSerializer();
                var items = new List<Dictionary<string, object>>();
                foreach (var b in backups)
                {
                    items.Add(new Dictionary<string, object>
                    {
                        { "live", b.Item1 },
                        { "bak", b.Item2 },
                        { "isDir", b.Item3 }
                    });
                }
                var payload = new Dictionary<string, object>
                {
                    { "updatedAt", DateTime.UtcNow.ToString("o") },
                    { "backups", items }
                };
                File.WriteAllText(txPath, ser.Serialize(payload), new UTF8Encoding(false));
            }
            catch { }
        }

        public static void RecoverInterruptedTransactionIfNeeded(string installDir, bool alreadyHoldsLock = false)
        {
            if (string.IsNullOrEmpty(installDir)) return;
            string normDir = NormalizeDirPath(installDir);
            string txPath = Path.Combine(normDir, "_update_tx.json");
            if (!File.Exists(txPath)) return;

            Mutex probeMutex = null;
            bool acquired = alreadyHoldsLock;
            try
            {
                if (!alreadyHoldsLock)
                {
                    string lockName = @"Local\T3Tools_UpdateLock_" + ComputeSha256Hex(normDir.ToLowerInvariant()).Substring(0, 16);
                    probeMutex = new Mutex(false, lockName);
                    try { acquired = probeMutex.WaitOne(0); }
                    catch (AbandonedMutexException) { acquired = true; }
                    // Another live updater holds the lock (e.g. during post-launch verification) -> do not touch backups
                    if (!acquired) return;
                }

                var ser = new JavaScriptSerializer();
                var tx = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(txPath, Encoding.UTF8));
                var rawList = tx != null && tx.ContainsKey("backups") ? tx["backups"] as System.Collections.IList : null;
                string exePath = Path.Combine(normDir, "T3Tools.exe");
                string cliPath = Path.Combine(normDir, "app", "bin", "t3tools.mjs");
                bool healthy = File.Exists(exePath) && File.Exists(cliPath);
                if (rawList != null)
                {
                    for (int i = rawList.Count - 1; i >= 0; i--)
                    {
                        var item = rawList[i] as Dictionary<string, object>;
                        if (item == null) continue;
                        string live = Convert.ToString(item.ContainsKey("live") ? item["live"] : "");
                        string bak = Convert.ToString(item.ContainsKey("bak") ? item["bak"] : "");
                        bool isDir = item.ContainsKey("isDir") && Convert.ToBoolean(item["isDir"]);
                        if (string.IsNullOrEmpty(live) || string.IsNullOrEmpty(bak)) continue;
                        bool bakExists = isDir ? Directory.Exists(bak) : File.Exists(bak);
                        if (!healthy && bakExists)
                        {
                            try
                            {
                                DeleteQuiet(live, isDir);
                                MoveWithRetry(bak, live, isDir);
                                Log("recovered interrupted swap item: " + live);
                            }
                            catch (Exception ex)
                            {
                                Log("recovery warning for " + live + ": " + ex.Message);
                            }
                        }
                        else if (healthy && bakExists)
                        {
                            DeleteQuiet(bak, isDir);
                        }
                    }
                }
                DeleteQuiet(txPath, false);
            }
            catch (Exception ex)
            {
                Log("RecoverInterruptedTransactionIfNeeded failed: " + ex.Message);
            }
            finally
            {
                if (probeMutex != null)
                {
                    if (acquired) { try { probeMutex.ReleaseMutex(); } catch { } }
                    probeMutex.Dispose();
                }
            }
        }

        public static void ScheduleCleanupUpdater(string updaterPath)
        {
            if (string.IsNullOrEmpty(updaterPath)) return;
            try
            {
                string full = Path.GetFullPath(updaterPath);
                string tempRoot = EnsureTrailingSep(Path.GetTempPath());
                string dedicatedDir = EnsureTrailingSep(Path.Combine(Path.GetTempPath(), "T3Tools-Updater"));
                string name = Path.GetFileName(full) ?? "";
                if (!full.StartsWith(dedicatedDir, StringComparison.OrdinalIgnoreCase) &&
                    !full.StartsWith(tempRoot, StringComparison.OrdinalIgnoreCase)) return;
                if (!name.StartsWith("T3Tools-updater-", StringComparison.OrdinalIgnoreCase) ||
                    !name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return;

                ThreadPool.QueueUserWorkItem(delegate
                {
                    for (int i = 0; i < 12; i++)
                    {
                        Thread.Sleep(500);
                        try
                        {
                            if (!File.Exists(full)) return;
                            File.Delete(full);
                            return;
                        }
                        catch { }
                    }
                });
            }
            catch { }
        }

        private static void RollbackBackups(List<Tuple<string, string, bool>> backups)
        {
            for (int i = backups.Count - 1; i >= 0; i--)
            {
                var b = backups[i];
                try
                {
                    DeleteQuiet(b.Item1, b.Item3);
                    MoveWithRetry(b.Item2, b.Item1, b.Item3);
                }
                catch (Exception rbEx)
                {
                    Log("rollback warning for " + b.Item1 + ": " + rbEx.Message);
                }
            }
        }

        public static int RunApplyUpdate(string[] args)
        {
            int oldPid = 0;
            string zipPath = "";
            string expectedSha = "";
            string installDir = "";
            string fromVer = "";
            string toVer = "";
            bool startInTray = false;
            bool noRelaunch = false;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? "";
                if (a == "--pid" && i + 1 < args.Length) int.TryParse(args[++i], out oldPid);
                else if (a == "--zip" && i + 1 < args.Length) zipPath = args[++i];
                else if (a == "--sha256" && i + 1 < args.Length) expectedSha = args[++i];
                else if (a == "--dst" && i + 1 < args.Length) installDir = args[++i];
                else if (a == "--from-version" && i + 1 < args.Length) fromVer = args[++i];
                else if (a == "--to-version" && i + 1 < args.Length) toVer = args[++i];
                else if (a == "--tray") startInTray = true;
                else if (a == "--no-relaunch") noRelaunch = true;
            }

            if (string.IsNullOrEmpty(zipPath) || string.IsNullOrEmpty(expectedSha) || string.IsNullOrEmpty(installDir))
            {
                Log("missing required arguments");
                return 2;
            }

            installDir = NormalizeDirPath(installDir);
            zipPath = Path.GetFullPath(zipPath);
            string lockName = @"Local\T3Tools_UpdateLock_" + ComputeSha256Hex(installDir.ToLowerInvariant()).Substring(0, 16);
            bool lockOwned;
            using (var updateMutex = new Mutex(true, lockName, out lockOwned))
            {
                if (!lockOwned)
                {
                    Log("another updater instance holds lock for " + installDir);
                    return 3;
                }

                string extractDir = Path.Combine(installDir, "_staging", "extract_" + Process.GetCurrentProcess().Id);
                string txPath = Path.Combine(installDir, "_update_tx.json");
                var backups = new List<Tuple<string, string, bool>>();

                Log(string.Format("starting update {0} -> {1} in {2}", fromVer, toVer, installDir));

                try
                {
                    // 1. Validate & extract package BEFORE stopping running processes (single-handle hash + zip)
                    DeleteQuiet(extractDir, true);
                    VerifyAndExtractZipSingleHandle(zipPath, expectedSha, extractDir);

                    string stagedExe = Path.Combine(extractDir, "T3Tools.exe");
                    string stagedApp = Path.Combine(extractDir, "app");
                    string stagedCli = Path.Combine(stagedApp, "bin", "t3tools.mjs");
                    if (!File.Exists(stagedExe) || !File.Exists(stagedCli))
                    {
                        throw new InvalidOperationException("更新包结构不完整（缺少 T3Tools.exe 或 app/bin/t3tools.mjs）");
                    }

                    string stagedPkgPath = Path.Combine(stagedApp, "package.json");
                    if (!string.IsNullOrEmpty(toVer) && File.Exists(stagedPkgPath))
                    {
                        var ser = new JavaScriptSerializer();
                        var pkgObj = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(stagedPkgPath, Encoding.UTF8));
                        string pkgVer = pkgObj != null && pkgObj.ContainsKey("version") ? Convert.ToString(pkgObj["version"]).Trim() : "";
                        if (!string.IsNullOrEmpty(pkgVer) && !string.Equals(pkgVer, toVer.Trim(), StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException(string.Format("更新包内版本号 ({0}) 与目标版本 ({1}) 不一致", pkgVer, toVer));
                        }
                    }

                    // 2. Recover any leftover interrupted transaction before starting a new swap
                    RecoverInterruptedTransactionIfNeeded(installDir, true);

                    // 3. Only after package is 100% validated, stop old tray & daemon processes
                    WaitForProcessExit(oldPid, 10000);
                    Thread.Sleep(350);
                    StopLingeringProcessesUnder(installDir);

                    string stagedRelease = Path.Combine(extractDir, "release.json");
                    string liveRelease = Path.Combine(installDir, "release.json");
                    if (File.Exists(stagedRelease))
                    {
                        PreserveInstallMode(liveRelease, stagedRelease);
                    }

                    string liveExe = Path.Combine(installDir, "T3Tools.exe");
                    string liveApp = Path.Combine(installDir, "app");
                    string liveRuntime = Path.Combine(installDir, "runtime");
                    string stagedRuntime = Path.Combine(extractDir, "runtime");
                    bool replaceRuntime = File.Exists(Path.Combine(stagedRuntime, "node.exe"));

                    // Persist the full rollback plan BEFORE performing any rename
                    var plannedPlan = new List<Tuple<string, string, bool>>();
                    if (Directory.Exists(liveApp)) plannedPlan.Add(Tuple.Create(liveApp, liveApp + ".bak", true));
                    if (File.Exists(liveExe)) plannedPlan.Add(Tuple.Create(liveExe, liveExe + ".bak", false));
                    if (File.Exists(stagedRelease) && File.Exists(liveRelease)) plannedPlan.Add(Tuple.Create(liveRelease, liveRelease + ".bak", false));
                    if (replaceRuntime && Directory.Exists(liveRuntime)) plannedPlan.Add(Tuple.Create(liveRuntime, liveRuntime + ".bak", true));
                    SaveTransaction(txPath, plannedPlan);

                    Action<string, string, bool> swapItem = delegate(string livePath, string newPath, bool isDir)
                    {
                        string bakPath = livePath + ".bak";
                        DeleteQuiet(bakPath, isDir);
                        if (isDir ? Directory.Exists(livePath) : File.Exists(livePath))
                        {
                            MoveWithRetry(livePath, bakPath, isDir);
                            backups.Add(Tuple.Create(livePath, bakPath, isDir));
                        }
                        MoveWithRetry(newPath, livePath, isDir);
                    };

                    swapItem(liveApp, stagedApp, true);
                    swapItem(liveExe, stagedExe, false);
                    if (File.Exists(stagedRelease)) swapItem(liveRelease, stagedRelease, false);
                    if (replaceRuntime) swapItem(liveRuntime, stagedRuntime, true);

                    // 4. Write marker & launch new executable BEFORE discarding .bak backups; verify startup survives
                    WriteMarkerJson("just-updated.json", new Dictionary<string, object>
                    {
                        { "fromVersion", fromVer ?? "" },
                        { "toVersion", toVer ?? "" },
                        { "updatedAt", DateTime.UtcNow.ToString("o") }
                    });

                    if (!noRelaunch)
                    {
                        var launched = RelaunchInstalledExe(liveExe, startInTray);
                        if (launched == null)
                        {
                            throw new InvalidOperationException("新版本启动失败，执行自动回滚");
                        }
                        try
                        {
                            if (launched.WaitForExit(1200) && launched.ExitCode != 0)
                            {
                                throw new InvalidOperationException("新版本启动后立即异常退出 (ExitCode " + launched.ExitCode + ")，执行自动回滚");
                            }
                        }
                        finally { launched.Dispose(); }
                    }

                    // 5. New version verified -> sync Installed Apps DisplayVersion and clean up backups/tx/staging
                    UpdateInnoDisplayVersionIfMatched(installDir, toVer);
                    foreach (var b in backups) DeleteQuiet(b.Item2, b.Item3);
                    DeleteQuiet(txPath, false);
                    DeleteQuiet(Path.Combine(installDir, "_staging"), true);
                    Log("update succeeded to " + toVer);
                    return 0;
                }
                catch (Exception ex)
                {
                    Log("update failed, rolling back: " + ex);
                    RollbackBackups(backups);
                    DeleteQuiet(txPath, false);
                    DeleteQuiet(extractDir, true);
                    DeleteQuiet(Path.Combine(GetPluginDataDir(), "just-updated.json"), false);
                    WriteMarkerJson("last-update-error.json", new Dictionary<string, object>
                    {
                        { "error", ex.Message },
                        { "at", DateTime.UtcNow.ToString("o") }
                    });
                    if (!noRelaunch)
                    {
                        var fallbackProc = RelaunchInstalledExe(Path.Combine(installDir, "T3Tools.exe"), startInTray);
                        if (fallbackProc != null) fallbackProc.Dispose();
                    }
                    return 1;
                }
            }
        }

        private static Process RelaunchInstalledExe(string exePath, bool startInTray)
        {
            if (!File.Exists(exePath)) return null;
            try
            {
                string selfExe = Application.ExecutablePath;
                var launchArgs = new List<string> { "--wait-restart", "--no-auto-launch-t3", "--cleanup-updater", "\"" + selfExe + "\"" };
                if (startInTray) launchArgs.Add("--tray");
                var psi = new ProcessStartInfo();
                psi.FileName = exePath;
                psi.Arguments = string.Join(" ", launchArgs.ToArray());
                psi.WorkingDirectory = Path.GetDirectoryName(exePath);
                psi.UseShellExecute = false;
                return Process.Start(psi);
            }
            catch (Exception ex)
            {
                Log("relaunch failed: " + ex.Message);
                return null;
            }
        }
    }

    internal static class DevAutoRebuild
    {
        private static bool PathsEqual(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
            try
            {
                return string.Equals(
                    Path.GetFullPath(a).TrimEnd('\\', '/'),
                    Path.GetFullPath(b).TrimEnd('\\', '/'),
                    StringComparison.OrdinalIgnoreCase
                );
            }
            catch
            {
                return string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
            }
        }

        private static string QuoteArg(string value)
        {
            if (string.IsNullOrEmpty(value)) return "\"\"";
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }

        private static string ResolveDevRepoRoot(string currentExePath)
        {
            try
            {
                if (string.Equals(Environment.GetEnvironmentVariable("T3TOOLS_DISABLE_DEV_REBUILD"), "1", StringComparison.Ordinal))
                {
                    return null;
                }
                if (string.IsNullOrEmpty(currentExePath) || !File.Exists(currentExePath)) return null;

                // 1. Direct execution from <repoRoot>\dist\T3Tools.exe
                string exeDir = Path.GetDirectoryName(currentExePath);
                if (!string.IsNullOrEmpty(exeDir) && string.Equals(Path.GetFileName(exeDir), "dist", StringComparison.OrdinalIgnoreCase))
                {
                    string candidate = Path.GetDirectoryName(exeDir);
                    if (IsValidDevRepoRoot(candidate)) return candidate;
                }

                // 2. Installed dev tray recorded in %USERPROFILE%\.t3tools\tray-config.json
                string home = Environment.GetEnvironmentVariable("USERPROFILE");
                if (string.IsNullOrEmpty(home)) home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                if (string.IsNullOrEmpty(home)) return null;
                string cfgPath = Path.Combine(Path.Combine(home, ".t3tools"), "tray-config.json");
                if (!File.Exists(cfgPath)) return null;

                var serializer = new JavaScriptSerializer();
                var dict = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(cfgPath, Encoding.UTF8));
                if (dict == null) return null;
                string repoRoot = dict.ContainsKey("repoRoot") && dict["repoRoot"] != null ? Convert.ToString(dict["repoRoot"]) : "";
                string installedExe = dict.ContainsKey("installedExe") && dict["installedExe"] != null ? Convert.ToString(dict["installedExe"]) : "";
                if (string.IsNullOrEmpty(repoRoot) || string.IsNullOrEmpty(installedExe)) return null;
                if (!PathsEqual(currentExePath, installedExe)) return null;
                return IsValidDevRepoRoot(repoRoot) ? repoRoot : null;
            }
            catch
            {
                return null;
            }
        }

        private static bool IsValidDevRepoRoot(string repoRoot)
        {
            if (string.IsNullOrEmpty(repoRoot)) return false;
            try
            {
                string srcPath = Path.Combine(Path.Combine(Path.Combine(repoRoot, "src"), "win-tray"), "T3ToolsTray.cs");
                string buildScript = Path.Combine(Path.Combine(repoRoot, "scripts"), "build-tray.ps1");
                return File.Exists(srcPath) && File.Exists(buildScript);
            }
            catch
            {
                return false;
            }
        }

        private static bool NeedsDevRefresh(string repoRoot, string currentExePath, out bool needsCompile, out string distExePath)
        {
            needsCompile = false;
            distExePath = Path.Combine(Path.Combine(repoRoot, "dist"), "T3Tools.exe");
            try
            {
                string srcPath = Path.Combine(Path.Combine(Path.Combine(repoRoot, "src"), "win-tray"), "T3ToolsTray.cs");
                string pkgPath = Path.Combine(repoRoot, "package.json");
                DateTime srcUtc = File.GetLastWriteTimeUtc(srcPath);
                DateTime pkgUtc = File.Exists(pkgPath) ? File.GetLastWriteTimeUtc(pkgPath) : DateTime.MinValue;
                DateTime latestInputUtc = pkgUtc > srcUtc ? pkgUtc : srcUtc;
                DateTime curExeUtc = File.GetLastWriteTimeUtc(currentExePath);
                DateTime distExeUtc = File.Exists(distExePath) ? File.GetLastWriteTimeUtc(distExePath) : DateTime.MinValue;

                if (distExeUtc == DateTime.MinValue || latestInputUtc > distExeUtc.AddSeconds(1))
                {
                    needsCompile = true;
                    return true;
                }
                if (!PathsEqual(currentExePath, distExePath) && distExeUtc > curExeUtc.AddSeconds(1))
                {
                    needsCompile = false;
                    return true;
                }
                if (latestInputUtc > curExeUtc.AddSeconds(1))
                {
                    needsCompile = true;
                    return true;
                }
            }
            catch { }
            return false;
        }

        public static bool TryBuildAndLaunchDevSwap(bool startInTray, bool skipAutoLaunchT3 = false)
        {
            string currentExePath = Application.ExecutablePath;
            string repoRoot = ResolveDevRepoRoot(currentExePath);
            if (string.IsNullOrEmpty(repoRoot)) return false;

            bool needsCompile;
            string distExePath;
            if (!NeedsDevRefresh(repoRoot, currentExePath, out needsCompile, out distExePath)) return false;

            string tempDir = Path.Combine(Path.GetTempPath(), "T3Tools-Updater");
            string swapExePath = Path.Combine(tempDir, "T3Tools-updater-dev-" + Guid.NewGuid().ToString("N") + ".exe");
            try
            {
                Directory.CreateDirectory(tempDir);
                bool runningDistDirectly = PathsEqual(currentExePath, distExePath);
                if (needsCompile)
                {
                    string buildScript = Path.Combine(Path.Combine(repoRoot, "scripts"), "build-tray.ps1");
                    string buildTarget = runningDistDirectly ? swapExePath : distExePath;
                    TrayLog.Event("dev auto-rebuild: compiling updated T3ToolsTray.cs -> " + buildTarget, false);

                    var psi = new ProcessStartInfo();
                    psi.FileName = "powershell.exe";
                    psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + QuoteArg(buildScript) + " -OutExe " + QuoteArg(buildTarget);
                    psi.WorkingDirectory = repoRoot;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.WindowStyle = ProcessWindowStyle.Hidden;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    using (Process proc = Process.Start(psi))
                    {
                        if (proc == null) return false;
                        string stderr = "";
                        string stdout = "";
                        Thread errReader = new Thread(delegate() { try { stderr = proc.StandardError.ReadToEnd(); } catch { } });
                        Thread outReader = new Thread(delegate() { try { stdout = proc.StandardOutput.ReadToEnd(); } catch { } });
                        errReader.IsBackground = true;
                        outReader.IsBackground = true;
                        errReader.Start();
                        outReader.Start();
                        if (!proc.WaitForExit(35000))
                        {
                            try { proc.Kill(); } catch { }
                            TrayLog.Event("dev auto-rebuild timeout", true);
                            return false;
                        }
                        errReader.Join(1000);
                        outReader.Join(1000);
                        if (proc.ExitCode != 0 || !File.Exists(buildTarget))
                        {
                            string detail = !string.IsNullOrEmpty(stderr) ? stderr.Trim() : stdout.Trim();
                            if (detail.Length > 400) detail = detail.Substring(0, 400);
                            TrayLog.Event("dev auto-rebuild failed (exit " + proc.ExitCode + "): " + detail, true);
                            try { if (File.Exists(swapExePath)) File.Delete(swapExePath); } catch { }
                            return false;
                        }
                    }
                    if (!runningDistDirectly)
                    {
                        File.Copy(distExePath, swapExePath, true);
                    }
                }
                else
                {
                    if (!File.Exists(distExePath)) return false;
                    TrayLog.Event("dev auto-rebuild: syncing newer dist\\T3Tools.exe", false);
                    File.Copy(distExePath, swapExePath, true);
                }

                var swapPsi = new ProcessStartInfo();
                swapPsi.FileName = swapExePath;
                swapPsi.Arguments = "--dev-swap --target " + QuoteArg(currentExePath) + " --pid " + Process.GetCurrentProcess().Id +
                    (startInTray ? " --tray" : "") + (skipAutoLaunchT3 ? " --no-auto-launch-t3" : "");
                swapPsi.UseShellExecute = false;
                swapPsi.CreateNoWindow = true;
                Process.Start(swapPsi);
                return true;
            }
            catch (Exception ex)
            {
                TrayLog.Event("dev auto-rebuild exception: " + ex.Message, true);
                try { if (File.Exists(swapExePath)) File.Delete(swapExePath); } catch { }
                return false;
            }
        }

        public static int RunDevSwap(string[] args)
        {
            string targetExe = "";
            int oldPid = 0;
            bool startInTray = false;
            bool skipAutoLaunchT3 = false;
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = args[i] ?? "";
                    if (string.Equals(a, "--target", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) targetExe = args[++i];
                    else if (string.Equals(a, "--pid", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) int.TryParse(args[++i], out oldPid);
                    else if (string.Equals(a, "--tray", StringComparison.OrdinalIgnoreCase)) startInTray = true;
                    else if (string.Equals(a, "--no-auto-launch-t3", StringComparison.OrdinalIgnoreCase)) skipAutoLaunchT3 = true;
                }
            }
            if (string.IsNullOrEmpty(targetExe) ||
                !string.Equals(Path.GetFileName(targetExe), "T3Tools.exe", StringComparison.OrdinalIgnoreCase)) return 1;

            string selfExe = Application.ExecutablePath;
            try
            {
                if (oldPid > 0)
                {
                    try
                    {
                        using (Process oldProc = Process.GetProcessById(oldPid))
                        {
                            oldProc.WaitForExit(9000);
                        }
                    }
                    catch { }
                }

                bool copied = false;
                Exception lastErr = null;
                for (int attempt = 0; attempt < 25; attempt++)
                {
                    try
                    {
                        File.Copy(selfExe, targetExe, true);
                        try { File.SetLastWriteTimeUtc(targetExe, DateTime.UtcNow); } catch { }
                        copied = true;
                        break;
                    }
                    catch (Exception ex)
                    {
                        lastErr = ex;
                        Thread.Sleep(150);
                    }
                }
                if (!copied)
                {
                    TrayLog.Event("dev-swap copy failed: " + (lastErr != null ? lastErr.Message : "unknown"), true);
                    return 2;
                }

                var launchPsi = new ProcessStartInfo();
                launchPsi.FileName = targetExe;
                launchPsi.Arguments = (startInTray ? "--tray " : "") + (skipAutoLaunchT3 ? "--no-auto-launch-t3 " : "") + "--wait-restart --skip-dev-rebuild --cleanup-updater " + QuoteArg(selfExe);
                launchPsi.WorkingDirectory = Path.GetDirectoryName(targetExe);
                launchPsi.UseShellExecute = false;
                Process.Start(launchPsi);
                return 0;
            }
            catch (Exception ex)
            {
                TrayLog.Event("dev-swap failed: " + ex.Message, true);
                return 3;
            }
        }
    }

    internal static class Program
    {
        private const string MutexName = @"Local\T3Tools_Tray_SingleInstance_v1";
        private const string WakeEventName = @"Local\T3Tools_Tray_Wakeup_v1";
        private const string QuitEventName = @"Local\T3Tools_Tray_Quit_v1";

        internal static bool RestartRequested;
        internal static bool RestartStartInTray;

        [STAThread]
        private static void Main(string[] args)
        {
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    if (string.Equals(args[i], "--apply-update", StringComparison.OrdinalIgnoreCase))
                    {
                        Environment.ExitCode = NativeAppUpdater.RunApplyUpdate(args);
                        return;
                    }
                    if (string.Equals(args[i], "--dev-swap", StringComparison.OrdinalIgnoreCase))
                    {
                        Environment.ExitCode = DevAutoRebuild.RunDevSwap(args);
                        return;
                    }
                    if (string.Equals(args[i], "--cleanup-updater", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                    {
                        NativeAppUpdater.ScheduleCleanupUpdater(args[i + 1]);
                    }
                }
            }

            bool startInTray = false;
            bool requestQuit = false;
            bool waitRestart = false;
            bool skipDevRebuild = false;
            bool skipAutoLaunchT3 = false;
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = (args[i] ?? "").Trim().ToLowerInvariant();
                    if (a == "--tray" || a == "--minimized" || a == "/tray") startInTray = true;
                    if (a == "--quit" || a == "--stop" || a == "--exit") requestQuit = true;
                    if (a == "--wait-restart") waitRestart = true;
                    if (a == "--skip-dev-rebuild") skipDevRebuild = true;
                    if (a == "--no-auto-launch-t3" || a == "--no-launch-t3") skipAutoLaunchT3 = true;
                }
            }

            bool createdNew;
            using (var mutex = new Mutex(true, MutexName, out createdNew))
            using (var wakeEvent = new EventWaitHandle(false, EventResetMode.AutoReset, WakeEventName))
            using (var quitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, QuitEventName))
            {
                if (requestQuit)
                {
                    if (!createdNew) quitEvent.Set();
                    return;
                }

                if (!createdNew)
                {
                    if (waitRestart)
                    {
                        bool acquired = false;
                        try
                        {
                            acquired = mutex.WaitOne(9000);
                        }
                        catch (AbandonedMutexException)
                        {
                            acquired = true;
                        }
                        if (!acquired)
                        {
                            TrayLog.Event("--wait-restart mutex wait timeout", true);
                            return;
                        }
                    }
                    else
                    {
                        if (!startInTray) wakeEvent.Set();
                        return;
                    }
                }

                if (!skipDevRebuild && DevAutoRebuild.TryBuildAndLaunchDevSwap(startInTray, skipAutoLaunchT3))
                {
                    return;
                }

                NativeMethods.EnableHighDpi();
                NativeAppUpdater.RecoverInterruptedTransactionIfNeeded(Path.GetDirectoryName(Application.ExecutablePath));
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new T3ToolsTrayForm(startInTray, skipAutoLaunchT3, wakeEvent, quitEvent));
            }

            if (RestartRequested)
            {
                if (DevAutoRebuild.TryBuildAndLaunchDevSwap(RestartStartInTray, true))
                {
                    return;
                }
                try
                {
                    var psi = new ProcessStartInfo();
                    psi.FileName = Application.ExecutablePath;
                    psi.Arguments = RestartStartInTray ? "--tray --wait-restart --no-auto-launch-t3" : "--wait-restart --no-auto-launch-t3";
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                }
                catch { }
            }
        }
    }
}
