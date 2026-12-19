using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Threading;
using Drawing = System.Drawing;
using Forms = System.Windows.Forms;

internal sealed class Pill : Application
{
    [STAThread]
    public static int Main(string[] args)
    {
        bool first;
        using (var mutex = new Mutex(true, @"Local\CapetLocal_T3Code_Pill", out first))
        {
            if (!first) return 0;
            AppContext.SetSwitch("Switch.System.Windows.DoNotScaleForDpiChanges", false);
            SetProcessDpiAwarenessContext(new IntPtr(-4)); // Per-monitor v2, before creating any HWND.
            var app = new Pill { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            app.Startup += delegate { app.Start(Array.IndexOf(args, "--smoke") >= 0); };
            return app.Run();
        }
    }

    sealed class Status
    {
        public Engine engine { get; set; }
        public Gpu gpu { get; set; }
        public Model[] models { get; set; }
        public bool paused { get; set; }
    }
    sealed class Engine
    {
        public string state { get; set; }
        public string modelId { get; set; }
        public int? ctx { get; set; }
        public string speculative { get; set; }
        public bool vision { get; set; }
        public bool paused { get; set; }
    }
    sealed class Model
    {
        public string id { get; set; }
        public string label { get; set; }
    }
    sealed class Gpu
    {
        public double? vramUsedMiB { get; set; }
        public double? vramTotalMiB { get; set; }
    }

    readonly HttpClient http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
    {
        BaseAddress = new Uri("http://127.0.0.1:8190/capet/"),
        Timeout = TimeSpan.FromSeconds(2)
    };
    readonly DispatcherTimer poll = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(2500) };
    readonly DispatcherTimer track = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
    Status status;
    bool polling, changing, exiting, smoke;
    int revision;
    string message;
    bool Paused { get { return status != null && (status.paused || status.engine.paused || status.engine.state == "paused"); } }
    bool Running { get { return status != null && !Paused && (status.engine.state == "ready" || status.engine.state == "starting"); } }

    async void Refresh()
    {
        if (polling || changing || exiting) return;
        polling = true;
        int requested = revision;
        try
        {
            string json = await http.GetStringAsync("status");
            var next = await Task.Run(() => new JavaScriptSerializer().Deserialize<Status>(json));
            if (requested != revision) return;
            status = next != null && next.engine != null ? next : null;
        }
        catch (HttpRequestException) { status = null; }
        catch (TaskCanceledException) { status = null; }
        catch (ArgumentException) { status = null; }
        catch (InvalidOperationException) { status = null; }
        catch (FormatException) { status = null; }
        catch (OverflowException) { status = null; }
        finally
        {
            polling = false;
            if (requested != revision && !changing && !exiting) Refresh();
        }
        if (exiting) return;
        Render();
        if (smoke) Shutdown();
    }

    async Task Post(string action)
    {
        using (var content = new StringContent("{}", Encoding.UTF8, "application/json"))
        using (var response = await http.PostAsync(action, content))
            response.EnsureSuccessStatusCode();
    }

    async void Command(string action)
    {
        if (changing || status == null || exiting) return;
        changing = true;
        revision++;
        message = null;
        bool resumeFirst = Paused && action == "apply";
        Render();
        try
        {
            if (resumeFirst) await Post("resume");
            await Post(action);
        }
        catch (TaskCanceledException) { message = "Délai dépassé. Vérifiez l’état du moteur."; }
        catch (HttpRequestException) { message = "Commande indisponible (" + action + "). Vérifiez la passerelle."; }
        finally { changing = false; }
        if (exiting) return;
        if (message != null && !popup.IsOpen) tray.ShowBalloonTip(3000, "IA locale", message, Forms.ToolTipIcon.Warning);
        Render();
        Refresh();
    }

    Window window;
    Popup popup;
    T Part<T>(string name) where T : class { return (T)window.FindName(name); }
    const string Layout = @"
<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
 WindowStyle='None' AllowsTransparency='True' Background='Transparent' ResizeMode='NoResize'
 ShowInTaskbar='False' ShowActivated='False' SizeToContent='WidthAndHeight'
 UseLayoutRounding='True' FontFamily='Segoe UI' FontSize='11.5' Foreground='#E4E4E7'
 TextOptions.TextFormattingMode='Display'>
 <Window.Resources>
  <Style TargetType='Button'>
   <Setter Property='Foreground' Value='#E4E4E7'/>
   <Setter Property='Background' Value='#27272A'/>
   <Setter Property='Cursor' Value='Hand'/>
   <Setter Property='Padding' Value='10,6'/>
   <Setter Property='Template'>
    <Setter.Value>
     <ControlTemplate TargetType='Button'>
      <Border Name='Surface' CornerRadius='12' Padding='{TemplateBinding Padding}' Background='{TemplateBinding Background}'>
       <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
      </Border>
      <ControlTemplate.Triggers>
       <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='Surface' Property='Background' Value='#232328'/></Trigger>
       <Trigger Property='IsPressed' Value='True'><Setter TargetName='Surface' Property='Background' Value='#3F3F46'/></Trigger>
       <Trigger Property='IsEnabled' Value='False'><Setter TargetName='Surface' Property='Opacity' Value='0.5'/></Trigger>
      </ControlTemplate.Triggers>
     </ControlTemplate>
    </Setter.Value>
   </Setter>
  </Style>
 </Window.Resources>
 <Border Name='Shell' Height='26' Background='#18181B' CornerRadius='13' BorderThickness='1' BorderBrush='#27272A'>
  <StackPanel Orientation='Horizontal'>
   <Button Name='Details' Background='Transparent' Padding='10,0,7,0'>
    <StackPanel Orientation='Horizontal'>
     <Ellipse Name='Dot' Width='7' Height='7' Margin='0,0,7,0'/>
     <TextBlock Name='Summary' VerticalAlignment='Center'/>
    </StackPanel>
   </Button>
   <Border Width='1' Height='12' Background='#3F3F46'/>
   <Button Name='Action' Width='26' Padding='0' Background='Transparent'>
    <Path Name='Glyph' Fill='#E4E4E7'/>
   </Button>
   <Popup Name='Panel' Placement='Bottom' VerticalOffset='5' AllowsTransparency='True' StaysOpen='False'>
    <Border Background='#18181B' BorderBrush='#3F3F46' CornerRadius='12' BorderThickness='1' Padding='15' Width='284'>
     <StackPanel TextElement.Foreground='#E4E4E7' TextElement.FontFamily='Segoe UI' TextElement.FontSize='12'>
      <TextBlock Name='ModelName' FontWeight='SemiBold' FontSize='14' TextWrapping='Wrap'/>
      <StackPanel Orientation='Horizontal' Margin='0,8,0,14'>
       <TextBlock Name='State' VerticalAlignment='Center'/>
       <TextBlock Name='Context' VerticalAlignment='Center' Margin='8,0,0,0'/>
       <Border Name='Flash' Background='#32323A' CornerRadius='5' Margin='6,0,0,0' Padding='5,2'><TextBlock Text='DFlash-2'/></Border>
       <Border Name='Vision' Background='#32323A' CornerRadius='5' Margin='6,0,0,0' Padding='5,2'><TextBlock Text='Vision'/></Border>
      </StackPanel>
      <TextBlock Name='Memory' Foreground='#D4D4D8'/>
      <Border Height='5' Background='#3F3F46' CornerRadius='2.5' Margin='0,7,0,14'>
       <Border Name='Fill' CornerRadius='2.5' HorizontalAlignment='Left' Background='#A1A1AA'/>
      </Border>
      <TextBlock Name='Error' Foreground='#FCA5A5' TextWrapping='Wrap' Margin='0,0,0,8'/>
      <UniformGrid Rows='1'>
       <Button Name='Toggle' Margin='0,0,3,0'/>
       <Button Name='Pause' Margin='3,0,0,0' Padding='4,6'/>
      </UniformGrid>
      <Button Name='Quit' Content='Quitter' Background='Transparent' Margin='0,6,0,0'/>
     </StackPanel>
    </Border>
   </Popup>
  </StackPanel>
 </Border>
</Window>";

    void CreateWindow()
    {
        window = (Window)XamlReader.Parse(Layout);
        popup = Part<Popup>("Panel");
        popup.PlacementTarget = Part<Border>("Shell");
        Part<Button>("Details").Click += delegate { popup.IsOpen = !popup.IsOpen; };
        Part<Button>("Action").Click += Toggle;
        Part<Button>("Toggle").Click += Toggle;
        Part<Button>("Pause").Click += Pause;
        Part<Button>("Quit").Click += delegate { Shutdown(); };
        window.DpiChanged += delegate { SchedulePosition(); };
        window.Closed += delegate { popup.IsOpen = false; window = null; owner = IntPtr.Zero; };
        Render();
    }

    void Toggle(object sender, EventArgs e) { Command(Running ? "stop" : "apply"); }
    void Pause(object sender, EventArgs e) { Command(Paused ? "resume" : "pause"); }

    void Render()
    {
        Engine engine = status == null ? null : status.engine;
        string state = engine == null ? "offline" : Paused ? "paused" : engine.state;
        string label, color;
        switch (state)
        {
            case "ready": label = "Prêt"; color = "#22C55E"; break;
            case "starting": label = "Chargement..."; color = "#F59E0B"; break;
            case "stopped": label = "Arrêté"; color = "#71717A"; break;
            case "paused": label = "En pause"; color = "#EF4444"; break;
            default: label = engine == null ? "Hors ligne" : "Erreur"; color = "#EF4444"; break;
        }
        bool enabled = engine != null && !changing;
        startItem.Enabled = enabled && !Running;
        stopItem.Enabled = enabled && Running;
        pauseItem.Enabled = enabled;
        pauseItem.Text = Paused ? "Reprendre" : "Pause (mode jeu)";
        tray.Text = "IA locale · " + label;
        UpdateIcon(color);
        if (window == null) return;
        Gpu gpu = status == null ? null : status.gpu;
        bool known = gpu != null && gpu.vramTotalMiB > 0 && gpu.vramUsedMiB >= 0;
        string memory = known ? String.Format(CultureInfo.GetCultureInfo("fr-FR"), "{0:F1} / {1:0.#} Go",
            gpu.vramUsedMiB / 1024, gpu.vramTotalMiB / 1024) : null;
        var brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(color));
        Part<System.Windows.Shapes.Ellipse>("Dot").Fill = brush;
        Part<TextBlock>("Summary").Text = known ? "GPU " + memory : "IA locale";
        Part<Button>("Details").ToolTip = label;
        Part<Button>("Action").ToolTip = Running ? "Libérer le GPU (décharger le modèle)" : "Démarrer le modèle local";
        Part<System.Windows.Shapes.Path>("Glyph").Data = Geometry.Parse(Running ? "M0,0 H8 V8 H0 Z" : "M0,0 L8,5 0,10 Z");
        Part<Button>("Action").IsEnabled = Part<Button>("Toggle").IsEnabled = Part<Button>("Pause").IsEnabled = enabled;
        Part<Button>("Toggle").Content = Running ? "Décharger GPU" : "Démarrer";
        Part<Button>("Pause").Content = pauseItem.Text;
        string model = engine == null ? null : engine.modelId;
        if (model != null && status.models != null)
            foreach (Model item in status.models)
                if (item != null && item.id == model) { model = item.label ?? model; break; }
        Part<TextBlock>("ModelName").Text = model ?? "IA locale";
        Part<TextBlock>("State").Text = label;
        Part<TextBlock>("State").Foreground = brush;
        Part<TextBlock>("Context").Text = engine != null && engine.ctx > 0 ? Math.Round(engine.ctx.Value / 1024.0) + "K" : "";
        Part<Border>("Flash").Visibility = Running && engine.speculative == "dflash" ? Visibility.Visible : Visibility.Collapsed;
        Part<Border>("Vision").Visibility = Running && engine.vision ? Visibility.Visible : Visibility.Collapsed;
        Part<TextBlock>("Memory").Text = "VRAM    " + (memory ?? "Indisponible");
        Part<Border>("Fill").Width = known ? 252 * Math.Min(1, gpu.vramUsedMiB.Value / gpu.vramTotalMiB.Value) : 0;
        Part<TextBlock>("Error").Text = message;
        Part<TextBlock>("Error").Visibility = message == null ? Visibility.Collapsed : Visibility.Visible;
        SchedulePosition();
    }

    readonly Forms.NotifyIcon tray = new Forms.NotifyIcon();
    readonly Forms.ContextMenuStrip menu = new Forms.ContextMenuStrip();
    Forms.ToolStripItem startItem, stopItem, pauseItem;
    string iconColor;

    void UpdateIcon(string color)
    {
        if (color == iconColor) return;
        using (var bitmap = new Drawing.Bitmap(32, 32))
        using (var g = Drawing.Graphics.FromImage(bitmap))
        using (var bg = new Drawing.SolidBrush(Drawing.Color.FromArgb(24,24,27)))
        using (var dot = new Drawing.SolidBrush(Drawing.ColorTranslator.FromHtml(color)))
        {
            g.SmoothingMode = Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.FillEllipse(bg, 0, 0, 31, 31);
            g.FillEllipse(dot, 6, 6, 19, 19);
            IntPtr handle = bitmap.GetHicon();
            try
            {
                var old = tray.Icon;
                using (var icon = Drawing.Icon.FromHandle(handle)) tray.Icon = (Drawing.Icon)icon.Clone();
                if (old != null) old.Dispose();
                iconColor = color;
            }
            finally { DestroyIcon(handle); }
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }
    delegate bool EnumProc(IntPtr hwnd, IntPtr data);
    delegate void EventProc(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int length);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out Rect rect, int size);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, EventProc callback, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);

    IntPtr owner;
    readonly List<IntPtr> hooks = new List<IntPtr>();
    EventProc callback;
    bool scheduled;

    static IntPtr FindWindow()
    {
        IntPtr match = IntPtr.Zero;
        var title = new StringBuilder(512);
        EnumWindows(delegate(IntPtr h, IntPtr unused) {
            if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero || GetWindowText(h, title, title.Capacity) == 0) return true;
            if (!title.ToString().Equals("T3 Code", StringComparison.OrdinalIgnoreCase))
            {
                int pid;
                GetWindowThreadProcessId(h, out pid);
                try
                {
                    using (var p = Process.GetProcessById(pid))
                    {
                        string name = p.ProcessName;
                        if (!name.StartsWith("T3 Code", StringComparison.OrdinalIgnoreCase) &&
                            !name.StartsWith("t3code", StringComparison.OrdinalIgnoreCase)) return true;
                    }
                }
                catch (ArgumentException) { return true; }
                catch (InvalidOperationException) { return true; }
                catch (System.ComponentModel.Win32Exception) { return true; }
            }
            match = h;
            return false;
        }, IntPtr.Zero);
        return match;
    }

    void SchedulePosition()
    {
        if (scheduled || exiting) return;
        scheduled = true;
        Dispatcher.BeginInvoke(DispatcherPriority.Render, new Action(delegate {
            scheduled = false;
            if (!exiting) Position();
        }));
    }

    void Position()
    {
        if (window == null) CreateWindow();
        if (owner == IntPtr.Zero || !IsWindowVisible(owner)) owner = FindWindow();
        Rect frame, buttons;
        double scale = GetDpiForWindow(owner) / 96.0;
        if (owner == IntPtr.Zero || scale <= 0 || IsIconic(owner) || !GetWindowRect(owner, out frame)
            || frame.Right - frame.Left < 700 * scale)
        {
            popup.IsOpen = false;
            if (window.IsVisible) window.Hide();
            return;
        }
        int width = frame.Right - frame.Left;
        int edge = DwmGetWindowAttribute(owner, 5, out buttons, Marshal.SizeOf(typeof(Rect))) == 0 &&
            buttons.Left > 0 && buttons.Right > buttons.Left && buttons.Right <= width
            ? buttons.Left : width - (int)Math.Round(148 * scale);
        var interop = new WindowInteropHelper(window);
        try
        {
            if (interop.Owner != owner) interop.Owner = owner;
        }
        catch (ArgumentException) { owner = IntPtr.Zero; return; } // Owner closed during discovery.
        catch (System.ComponentModel.Win32Exception) { owner = IntPtr.Zero; return; }
        window.Measure(new Size(Double.PositiveInfinity, Double.PositiveInfinity));
        int x = frame.Left + edge - (int)Math.Round((window.DesiredSize.Width + 6) * scale);
        int y = frame.Top + (int)Math.Round(7 * scale);
        if (!window.IsVisible)
        {
            window.Left = x / scale;
            window.Top = y / scale;
            window.Show();
        }
        window.UpdateLayout();
        Rect current;
        if (!GetWindowRect(interop.Handle, out current)) return;
        x = frame.Left + edge - (current.Right - current.Left) - (int)Math.Round(6 * scale);
        y = frame.Top + (int)Math.Round((40 * scale - (current.Bottom - current.Top)) / 2);
        if (current.Left != x || current.Top != y)
        {
            popup.IsOpen = false;
            SetWindowPos(interop.Handle, IntPtr.Zero, x, y, 0, 0, 0x15); // NOSIZE | NOZORDER | NOACTIVATE
        }
    }

    void Start(bool test)
    {
        smoke = test;
        startItem = menu.Items.Add("Démarrer", null, delegate { Command("apply"); });
        stopItem = menu.Items.Add("Décharger GPU", null, delegate { Command("stop"); });
        pauseItem = menu.Items.Add("Pause (mode jeu)", null, Pause);
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("Quitter", null, delegate { Shutdown(); });
        tray.ContextMenuStrip = menu;
        CreateWindow();
        tray.Visible = true;
        callback = delegate(IntPtr hook, uint kind, IntPtr h, int obj, int child, uint thread, uint time) {
            if (kind == 3)
            {
                if (popup.IsOpen && h != owner && window != null && h != new WindowInteropHelper(window).Handle)
                    popup.IsOpen = false;
                SchedulePosition();
            }
            else if (h == owner && obj == 0 && child == 0)
            {
                if (kind == 0x8001) owner = IntPtr.Zero;
                SchedulePosition();
            }
        };
        // Foreground, minimize start/end, object destroy and location change. Skip our own process.
        foreach (uint id in new uint[] { 3, 0x16, 0x17, 0x8001, 0x800B })
            hooks.Add(SetWinEventHook(id, id, IntPtr.Zero, callback, 0, 0, 2));
        track.Tick += delegate { SchedulePosition(); };
        poll.Tick += delegate { Refresh(); };
        track.Start();
        poll.Start();
        Position();
        Refresh();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        exiting = true;
        track.Stop();
        poll.Stop();
        foreach (var hook in hooks) if (hook != IntPtr.Zero) UnhookWinEvent(hook);
        http.Dispose();
        tray.Visible = false;
        var icon = tray.Icon;
        tray.Dispose();
        if (icon != null) icon.Dispose();
        menu.Dispose();
        base.OnExit(e);
    }
}
