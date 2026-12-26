using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class Launcher : Form
{
    private readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill };
    private readonly Label status = new Label {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
        Text = "正在启动 JYSHarness…", BackColor = Color.White
    };
    private readonly Process server = new Process();
    private readonly TaskCompletionSource<Uri> ready = new TaskCompletionSource<Uri>();
    private readonly StringBuilder errors = new StringBuilder();
    private bool started;
    private bool closing;

    private Launcher(bool demo)
    {
        Text = demo ? "JYSHarness · 离线演示" : "JYSHarness";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(720, 520);
        var area = Screen.FromPoint(Cursor.Position).WorkingArea;
        Size = new Size(Math.Min(1280, area.Width), Math.Min(880, area.Height));
        Controls.Add(status);
        Controls.Add(view);
        status.BringToFront();
        Shown += async (s, e) => {
            try { await StartApp(demo); }
            catch (Exception ex) { Fail(ex.Message); }
        };
    }

    private async Task StartApp(bool demo)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string runtime = Path.Combine(root, "runtime");
        string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "JYSHarness", demo ? "Demo" : "Desktop");
        string workspace = demo ? Path.Combine(data, "workspace") : Path.Combine(profile, "jysharness-workspace");
        Directory.CreateDirectory(workspace);
        var start = new ProcessStartInfo {
            FileName = Path.Combine(runtime, "node.exe"),
            Arguments = "\"" + Path.Combine(root, @"src\cli\main.ts") + "\" serve --port 0"
                + (demo ? " --provider mock" : ""),
            WorkingDirectory = workspace, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardErrorEncoding = Encoding.UTF8, StandardOutputEncoding = Encoding.UTF8
        };
        start.EnvironmentVariables["PATH"] = runtime + ";" + start.EnvironmentVariables["PATH"];
        start.EnvironmentVariables["JYS_DESKTOP_LAUNCHER"] = "webview2";
        if (demo) start.EnvironmentVariables["HARNESS_HOME"] = Path.Combine(data, "config");
        server.StartInfo = start;
        server.ErrorDataReceived += (s, e) => {
            if (e.Data == null) return;
            lock (errors) {
                errors.AppendLine(e.Data);
                if (errors.Length > 1600) errors.Remove(0, errors.Length - 1600);
            }
        };
        server.OutputDataReceived += (s, e) => {
            if (e.Data == null) {
                if (!ready.TrySetException(new Exception("本地服务未能启动。")) && IsHandleCreated && !closing)
                    BeginInvoke(new Action(() => Fail("本地服务意外退出，请重新打开应用。")));
                return;
            }
            const string prefix = "JYS_READY ";
            Uri url;
            if (e.Data.StartsWith(prefix, StringComparison.Ordinal) &&
                Uri.TryCreate(e.Data.Substring(prefix.Length), UriKind.Absolute, out url) &&
                url.Scheme == "http" && url.Host == "127.0.0.1" && url.Port > 0)
                ready.TrySetResult(url);
        };
        started = server.Start();
        server.BeginErrorReadLine();
        server.BeginOutputReadLine();
        var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(data, "WebView2"));
        if (closing) return;
        await view.EnsureCoreWebView2Async(env);
        if (await Task.WhenAny(ready.Task, Task.Delay(45000)) != ready.Task)
            throw new TimeoutException("本地服务启动超时，请检查 MCP 服务器配置。");
        Uri home = await ready.Task;
        if (closing) return;
        view.CoreWebView2.NewWindowRequested += (s, e) => e.Handled = true;
        view.CoreWebView2.NavigationStarting += (s, e) => {
            Uri target;
            e.Cancel = !Uri.TryCreate(e.Uri, UriKind.Absolute, out target) || target.Scheme != home.Scheme
                || target.Host != home.Host || target.Port != home.Port;
        };
        view.CoreWebView2.NavigationCompleted += (s, e) => {
            if (!e.IsSuccess && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                Fail("无法载入应用界面：" + e.WebErrorStatus);
            else { status.Hide(); view.Focus(); }
        };
        view.Source = home;
    }

    private void Fail(string message)
    {
        if (closing) return;
        string detail;
        lock (errors) detail = errors.ToString();
        MessageBox.Show(this, message + "\n" + detail, "JYSHarness", MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        closing = true;
        view.Dispose();
        if (started && !server.HasExited) {
            try {
                server.StandardInput.Close();
                if (!server.WaitForExit(6000)) server.Kill();
            } catch (InvalidOperationException) { } // Already exited.
        }
        server.Dispose();
        base.OnFormClosed(e);
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool first;
        using (var instance = new Mutex(true, @"Local\JYSHarness.Desktop", out first)) {
            if (!first) {
                MessageBox.Show("JYSHarness 已在运行，请切换到已打开的窗口。", "JYSHarness");
                return 0;
            }
            try {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var window = new Launcher(Array.IndexOf(args, "--demo") >= 0))
                    Application.Run(window);
                return 0;
            } catch (Exception ex) {
                MessageBox.Show(ex.Message, "JYSHarness", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }
}
