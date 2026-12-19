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
using System.Windows.Media.Animation;
using System.Windows.Threading;
using Drawing = System.Drawing;
using Forms = System.Windows.Forms;
using Shapes = System.Windows.Shapes;

// Compagnon IA locale pour T3 Code (Windows).
// Une petite pastille posée dans la barre de titre de T3 Code, à gauche de ses trois boutons de
// panneaux. Elle n'est visible que lorsque T3 Code est la fenêtre active : dès qu'une autre
// application passe au premier plan, elle disparaît. Jamais Topmost.
internal sealed class Pill : Application
{
    [STAThread]
    public static int Main(string[] args)
    {
        // Per-monitor v2 avant toute création de HWND (et avant que WPF ne s'initialise).
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        bool first;
        using (var mutex = new Mutex(true, @"Local\CapetLocal_T3Code_Pill", out first))
        {
            if (!first) return 0;
            AppContext.SetSwitch("Switch.System.Windows.DoNotScaleForDpiChanges", false);
            var app = new Pill { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            app.Startup += delegate { app.Start(Array.IndexOf(args, "--smoke") >= 0); };
            return app.Run();
        }
    }

    // ------------------------------------------------------------------ Géométrie (mesurée)
    // Mesures faites sur une capture physique de T3 Code (DPI 168, titleBarStyle "hidden") :
    //   0..140 DIP depuis le bord droit : boutons Windows (réduire, agrandir, fermer) ;
    //   140..292 DIP : les trois boutons de panneaux de T3 Code (fichiers, terminal, barre latérale),
    //                  pictogrammes visibles entre 166 et 277 DIP, centrés verticalement à 28,3 DIP.
    const double RightOffsetDip = 308.0;     // 292 DIP occupés + 16 DIP d'air.
    const double IconCenterDip = 28.3;       // Centre vertical des pictogrammes de T3 Code.
    const double MinOwnerWidthDip = 900.0;   // En dessous, la barre de titre n'a plus la place.
    const double PopoverWidth = 244.0;

    // ------------------------------------------------------------------ État de la passerelle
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
    readonly DispatcherTimer track = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(200) };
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
        if (message != null && (popup == null || !popup.IsOpen))
            tray.ShowBalloonTip(3000, "IA locale", message, Forms.ToolTipIcon.Warning);
        Render();
        Refresh();
    }

    // ------------------------------------------------------------------ Interface
    Window window;
    Popup popup;
    Border shell;
    readonly SolidColorBrush shellFill = Brush("#0D0D10");
    readonly SolidColorBrush shellStroke = Brush("#232327");
    readonly SolidColorBrush glyphFill = Brush("#A1A1AA");
    int popupClosedAt = Environment.TickCount - 10000;
    T Part<T>(string name) where T : class { return (T)window.FindName(name); }

    const string Layout = @"
<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
 xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
 WindowStyle='None' AllowsTransparency='True' Background='Transparent' ResizeMode='NoResize'
 ShowInTaskbar='False' ShowActivated='False' Topmost='False' SizeToContent='WidthAndHeight'
 UseLayoutRounding='True' SnapsToDevicePixels='True' Focusable='False'
 FontFamily='Segoe UI' FontSize='11.5' Foreground='#D4D4D8'
 TextOptions.TextFormattingMode='Display'>
 <Window.Resources>
  <Style x:Key='Plain' TargetType='Button'>
   <Setter Property='Focusable' Value='False'/>
   <Setter Property='Cursor' Value='Hand'/>
   <Setter Property='Template'>
    <Setter.Value>
     <ControlTemplate TargetType='Button'>
      <Border Background='Transparent' Padding='{TemplateBinding Padding}'>
       <ContentPresenter VerticalAlignment='Center'/>
      </Border>
     </ControlTemplate>
    </Setter.Value>
   </Setter>
  </Style>
  <Style x:Key='Icon' TargetType='Button'>
   <Setter Property='Focusable' Value='False'/>
   <Setter Property='Cursor' Value='Hand'/>
   <Setter Property='Width' Value='20'/>
   <Setter Property='Height' Value='20'/>
   <Setter Property='Template'>
    <Setter.Value>
     <ControlTemplate TargetType='Button'>
      <Border Name='Hit' Background='Transparent' CornerRadius='5'>
       <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
      </Border>
      <ControlTemplate.Triggers>
       <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='Hit' Property='Background' Value='#1F1F24'/></Trigger>
       <Trigger Property='IsPressed' Value='True'><Setter TargetName='Hit' Property='Background' Value='#27272C'/></Trigger>
       <Trigger Property='IsEnabled' Value='False'><Setter Property='Opacity' Value='0.4'/></Trigger>
      </ControlTemplate.Triggers>
     </ControlTemplate>
    </Setter.Value>
   </Setter>
  </Style>
  <Style x:Key='Wide' TargetType='Button'>
   <Setter Property='Focusable' Value='False'/>
   <Setter Property='Cursor' Value='Hand'/>
   <Setter Property='Height' Value='28'/>
   <Setter Property='FontSize' Value='12'/>
   <Setter Property='Foreground' Value='#E4E4E7'/>
   <Setter Property='Background' Value='#16161A'/>
   <Setter Property='BorderBrush' Value='#26262C'/>
   <Setter Property='Template'>
    <Setter.Value>
     <ControlTemplate TargetType='Button'>
      <Border Name='Surface' CornerRadius='6' BorderThickness='1'
        Background='{TemplateBinding Background}' BorderBrush='{TemplateBinding BorderBrush}'>
       <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
      </Border>
      <ControlTemplate.Triggers>
       <Trigger Property='IsMouseOver' Value='True'>
        <Setter TargetName='Surface' Property='Background' Value='#1E1E23'/>
        <Setter TargetName='Surface' Property='BorderBrush' Value='#34343B'/>
       </Trigger>
       <Trigger Property='IsPressed' Value='True'><Setter TargetName='Surface' Property='Background' Value='#26262B'/></Trigger>
       <Trigger Property='IsEnabled' Value='False'><Setter Property='Opacity' Value='0.45'/></Trigger>
      </ControlTemplate.Triggers>
     </ControlTemplate>
    </Setter.Value>
   </Setter>
  </Style>
  <Style x:Key='Ghost' TargetType='Button' BasedOn='{StaticResource Wide}'>
   <Setter Property='Foreground' Value='#71717A'/>
   <Setter Property='Background' Value='Transparent'/>
   <Setter Property='BorderBrush' Value='Transparent'/>
  </Style>
  <Style x:Key='Badge' TargetType='Border'>
   <Setter Property='Background' Value='#16161A'/>
   <Setter Property='BorderBrush' Value='#26262C'/>
   <Setter Property='BorderThickness' Value='1'/>
   <Setter Property='CornerRadius' Value='4'/>
   <Setter Property='Padding' Value='5,1,5,1'/>
   <Setter Property='Margin' Value='0,0,4,4'/>
   <Setter Property='TextElement.FontSize' Value='10.5'/>
   <Setter Property='TextElement.Foreground' Value='#A1A1AA'/>
  </Style>
 </Window.Resources>
 <Border Name='Shell' Height='26' CornerRadius='7' BorderThickness='1'>
  <StackPanel Orientation='Horizontal'>
   <Button Name='Details' Style='{StaticResource Plain}' Height='24' Padding='9,0,8,0'>
    <StackPanel Orientation='Horizontal'>
     <Ellipse Name='Dot' Width='6.5' Height='6.5' VerticalAlignment='Center' Margin='0,0,7,0'/>
     <TextBlock Name='Summary' VerticalAlignment='Center' Margin='0,0,0,1'/>
    </StackPanel>
   </Button>
   <Border Width='1' Height='12' Background='#232327' VerticalAlignment='Center'/>
   <Button Name='Action' Style='{StaticResource Icon}' Margin='2,0,2,0'>
    <Path Name='Glyph' Stretch='None'/>
   </Button>
   <Popup Name='Panel' Placement='Bottom' VerticalOffset='6' AllowsTransparency='True'
     StaysOpen='False' PopupAnimation='Fade'>
    <Border Background='#0E0E11' BorderBrush='#26262C' BorderThickness='1' CornerRadius='10'
      Padding='12' Width='244' TextOptions.TextFormattingMode='Display'
      TextElement.FontFamily='Segoe UI' TextElement.FontSize='12' TextElement.Foreground='#E4E4E7'>
     <StackPanel>
      <TextBlock Text='IA locale' FontSize='10.5' Foreground='#71717A'/>
      <TextBlock Name='ModelName' FontSize='13' FontWeight='SemiBold' Foreground='#FAFAFA'
        TextTrimming='CharacterEllipsis' Margin='0,2,0,9'/>
      <WrapPanel Margin='0,0,0,8'>
       <Border Name='StatePill' CornerRadius='4' BorderThickness='1' Padding='6,1,7,1' Margin='0,0,4,4'>
        <StackPanel Orientation='Horizontal'>
         <Ellipse Name='StateDot' Width='5' Height='5' VerticalAlignment='Center' Margin='0,0,5,0'/>
         <TextBlock Name='State' FontSize='10.5'/>
        </StackPanel>
       </Border>
       <Border Name='ContextBadge' Style='{StaticResource Badge}'><TextBlock Name='Context'/></Border>
       <Border Name='Flash' Style='{StaticResource Badge}'><TextBlock Text='DFlash-2'/></Border>
       <Border Name='Vision' Style='{StaticResource Badge}'><TextBlock Text='Vision'/></Border>
      </WrapPanel>
      <DockPanel Margin='0,0,0,6'>
       <TextBlock Text='VRAM' FontSize='11' Foreground='#71717A'/>
       <TextBlock Name='Memory' FontSize='11' Foreground='#D4D4D8' HorizontalAlignment='Right'/>
      </DockPanel>
      <Border Height='3' CornerRadius='1.5' Background='#1E1E23' Margin='0,0,0,12'>
       <Border Name='Fill' CornerRadius='1.5' HorizontalAlignment='Left'/>
      </Border>
      <TextBlock Name='Error' Foreground='#F87171' FontSize='11' TextWrapping='Wrap' Margin='0,0,0,10'/>
      <Button Name='Toggle' Style='{StaticResource Wide}'/>
      <Button Name='Pause' Style='{StaticResource Wide}' Margin='0,6,0,0'/>
      <Border Height='1' Background='#1C1C21' Margin='0,10,0,6'/>
      <Button Name='Quit' Style='{StaticResource Ghost}' Content='Quitter'/>
     </StackPanel>
    </Border>
   </Popup>
  </StackPanel>
 </Border>
</Window>";

    static SolidColorBrush Brush(string color) { return new SolidColorBrush(ToColor(color)); }
    static Color ToColor(string color) { return (Color)ColorConverter.ConvertFromString(color); }
    static SolidColorBrush Frozen(string color) { var b = Brush(color); b.Freeze(); return b; }
    static void Fade(SolidColorBrush brush, string color)
    {
        brush.BeginAnimation(SolidColorBrush.ColorProperty,
            new ColorAnimation(ToColor(color), new Duration(TimeSpan.FromMilliseconds(120))));
    }

    void CreateWindow()
    {
        window = (Window)XamlReader.Parse(Layout);
        popup = Part<Popup>("Panel");
        shell = Part<Border>("Shell");
        shell.Background = shellFill;
        shell.BorderBrush = shellStroke;
        Part<Shapes.Path>("Glyph").Fill = glyphFill;
        popup.PlacementTarget = shell;
        popup.Opened += delegate { UpdateHover(); };
        popup.Closed += delegate { popupClosedAt = Environment.TickCount; UpdateHover(); };
        shell.MouseEnter += delegate { UpdateHover(); };
        shell.MouseLeave += delegate { UpdateHover(); };
        var action = Part<Button>("Action");
        action.MouseEnter += delegate { UpdateGlyphColor(); };
        action.MouseLeave += delegate { UpdateGlyphColor(); };
        action.IsEnabledChanged += delegate { UpdateGlyphColor(); };
        action.Click += Toggle;
        Part<Button>("Details").Click += delegate { TogglePopover(); };
        Part<Button>("Toggle").Click += Toggle;
        Part<Button>("Pause").Click += Pause;
        Part<Button>("Quit").Click += delegate { Shutdown(); };
        window.DpiChanged += delegate { SchedulePosition(); };
        window.Closed += delegate
        {
            // Si T3 Code détruit sa fenêtre, Windows détruit aussi la pastille qu'elle possède.
            if (popup != null) popup.IsOpen = false;
            window = null; popup = null; shell = null;
        };
        Render();
    }

    void TogglePopover()
    {
        if (popup == null || shell == null) return;
        if (popup.IsOpen) { popup.IsOpen = false; return; }
        // Le clic qui vient de refermer la fenêtre (StaysOpen=false) ne doit pas la rouvrir.
        if (unchecked(Environment.TickCount - popupClosedAt) < 250) return;
        PlacePopover();
        popup.IsOpen = true;
    }

    void PlacePopover()
    {
        if (popup == null || shell == null) return;
        // Bord droit du panneau aligné sur le bord droit de la pastille.
        double offset = Math.Round(shell.ActualWidth - PopoverWidth);
        if (popup.IsOpen && popup.HorizontalOffset == offset) popup.HorizontalOffset = offset + 0.01; // force le recalcul.
        popup.HorizontalOffset = offset;
    }

    void UpdateHover()
    {
        if (shell == null) return;
        bool hot = shell.IsMouseOver || (popup != null && popup.IsOpen);
        Fade(shellFill, hot ? "#17171B" : "#0D0D10");
        Fade(shellStroke, hot ? "#323238" : "#232327");
    }

    void UpdateGlyphColor()
    {
        if (window == null) return;
        var action = Part<Button>("Action");
        string color = !action.IsEnabled ? "#52525B"
            : action.IsMouseOver ? (Running ? "#EF4444" : "#22C55E")
            : "#A1A1AA";
        Fade(glyphFill, color);
    }

    void Toggle(object sender, EventArgs e) { Command(Running ? "stop" : "apply"); }
    void Pause(object sender, EventArgs e) { Command(Paused ? "resume" : "pause"); }

    void Render()
    {
        Engine engine = status == null ? null : status.engine;
        string state = engine == null ? "offline" : Paused ? "paused" : engine.state;
        string label, dot, text, accent;
        switch (state)
        {
            case "ready": label = "Prêt"; dot = "#22C55E"; text = "#D4D4D8"; accent = "#4ADE80"; break;
            case "starting": label = "Chargement du modèle local"; dot = "#F59E0B"; text = accent = "#FBBF24"; break;
            case "stopped": label = "Arrêté"; dot = "#52525B"; text = accent = "#A1A1AA"; break;
            case "paused": label = "En pause"; dot = "#EF4444"; text = accent = "#F87171"; break;
            case "offline": label = "Hors ligne"; dot = "#52525B"; text = "#71717A"; accent = "#A1A1AA"; break;
            default: label = "Erreur"; dot = "#EF4444"; text = accent = "#F87171"; break;
        }
        bool enabled = engine != null && !changing;
        startItem.Enabled = enabled && !Running;
        stopItem.Enabled = enabled && Running;
        pauseItem.Enabled = enabled;
        pauseItem.Text = Paused ? "Reprendre" : "Mode Pause (jeu)";
        tray.Text = "IA locale · " + label;
        UpdateIcon(dot);
        if (window == null) return;

        Gpu gpu = status == null ? null : status.gpu;
        bool known = gpu != null && gpu.vramTotalMiB > 0 && gpu.vramUsedMiB >= 0;
        var fr = CultureInfo.GetCultureInfo("fr-FR");
        string memory = known ? String.Format(fr, "{0:0.0} / {1:0} Go", gpu.vramUsedMiB / 1024, gpu.vramTotalMiB / 1024) : null;
        double ratio = known ? Math.Min(1, gpu.vramUsedMiB.Value / gpu.vramTotalMiB.Value) : 0;

        Part<Shapes.Ellipse>("Dot").Fill = Frozen(dot);
        var summary = Part<TextBlock>("Summary");
        summary.Text = state == "ready" ? (memory ?? label) : label;
        summary.Foreground = Frozen(text);
        Part<Button>("Details").ToolTip = "IA locale · " + label + (memory != null ? " · VRAM " + memory : "");

        var action = Part<Button>("Action");
        action.ToolTip = Running ? "Décharger le modèle (libérer le GPU)" : "Démarrer le modèle local";
        Part<Shapes.Path>("Glyph").Data = Running
            ? (Geometry)new RectangleGeometry(new Rect(0, 0, 7, 7), 1.2, 1.2)
            : Geometry.Parse("M0.5,0 L7,4 L0.5,8 Z");
        action.IsEnabled = Part<Button>("Toggle").IsEnabled = Part<Button>("Pause").IsEnabled = enabled;
        Part<Button>("Toggle").Content = Running ? "Décharger GPU" : "Démarrer";
        Part<Button>("Pause").Content = Paused ? "Reprendre" : "Mode Pause (jeu)";
        UpdateGlyphColor();

        string model = engine == null ? null : engine.modelId;
        if (model != null && status.models != null)
            foreach (Model item in status.models)
                if (item != null && item.id == model) { model = item.label ?? model; break; }
        Part<TextBlock>("ModelName").Text = model ?? "Aucun modèle";
        var dotColor = ToColor(dot);
        var pill = Part<Border>("StatePill");
        pill.Background = new SolidColorBrush(Color.FromArgb(0x1C, dotColor.R, dotColor.G, dotColor.B));
        pill.BorderBrush = new SolidColorBrush(Color.FromArgb(0x38, dotColor.R, dotColor.G, dotColor.B));
        Part<Shapes.Ellipse>("StateDot").Fill = Frozen(dot);
        Part<TextBlock>("State").Text = label;
        Part<TextBlock>("State").Foreground = Frozen(accent);
        bool ctx = engine != null && engine.ctx > 0;
        Part<TextBlock>("Context").Text = ctx ? Math.Round(engine.ctx.Value / 1024.0) + "K ctx" : "";
        Part<Border>("ContextBadge").Visibility = ctx ? Visibility.Visible : Visibility.Collapsed;
        Part<Border>("Flash").Visibility = Running && engine.speculative == "dflash" ? Visibility.Visible : Visibility.Collapsed;
        Part<Border>("Vision").Visibility = Running && engine.vision ? Visibility.Visible : Visibility.Collapsed;
        Part<TextBlock>("Memory").Text = memory ?? "Indisponible";
        var fill = Part<Border>("Fill");
        fill.Width = Math.Round((PopoverWidth - 26) * ratio);
        fill.Background = Frozen(ratio > 0.9 ? "#F59E0B" : "#A1A1AA");
        Part<TextBlock>("Error").Text = message;
        Part<TextBlock>("Error").Visibility = message == null ? Visibility.Collapsed : Visibility.Visible;
        SchedulePosition();
    }

    // ------------------------------------------------------------------ Zone de notification
    readonly Forms.NotifyIcon tray = new Forms.NotifyIcon();
    readonly Forms.ContextMenuStrip menu = new Forms.ContextMenuStrip();
    Forms.ToolStripItem startItem, stopItem, pauseItem;
    string iconColor;

    void UpdateIcon(string color)
    {
        if (color == iconColor) return;
        using (var bitmap = new Drawing.Bitmap(32, 32))
        using (var g = Drawing.Graphics.FromImage(bitmap))
        using (var bg = new Drawing.SolidBrush(Drawing.Color.FromArgb(13, 13, 16)))
        using (var ring = new Drawing.Pen(Drawing.Color.FromArgb(50, 50, 56), 2))
        using (var dotBrush = new Drawing.SolidBrush(Drawing.ColorTranslator.FromHtml(color)))
        {
            g.SmoothingMode = Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.FillEllipse(bg, 1, 1, 29, 29);
            g.DrawEllipse(ring, 1, 1, 29, 29);
            g.FillEllipse(dotBrush, 9, 9, 13, 13);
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

    // ------------------------------------------------------------------ Win32
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }
    delegate bool EnumProc(IntPtr hwnd, IntPtr data);
    delegate void EventProc(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hwnd, int index, int value);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT rect, int size);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, EventProc callback, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);

    const uint EVENT_SYSTEM_FOREGROUND = 0x0003, EVENT_SYSTEM_MINIMIZESTART = 0x0016, EVENT_SYSTEM_MINIMIZEEND = 0x0017;
    const uint EVENT_OBJECT_DESTROY = 0x8001, EVENT_OBJECT_LOCATIONCHANGE = 0x800B;
    const uint WINEVENT_OUTOFCONTEXT = 0, WINEVENT_SKIPOWNPROCESS = 2;
    const int DWMWA_EXTENDED_FRAME_BOUNDS = 9, GWL_EXSTYLE = -20;
    const int WS_EX_TOOLWINDOW = 0x80, WS_EX_APPWINDOW = 0x40000, WS_EX_NOACTIVATE = 0x08000000;
    const int SW_HIDE = 0, SW_SHOWNA = 8;
    const uint SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2, SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10, SWP_NOOWNERZORDER = 0x200;
    static readonly IntPtr HWND_TOP = IntPtr.Zero;

    // ------------------------------------------------------------------ Suivi de T3 Code
    readonly int ownPid = Process.GetCurrentProcess().Id;
    readonly Dictionary<int, bool> t3Processes = new Dictionary<int, bool>();
    int processCacheAt = Environment.TickCount;
    IntPtr owner;
    int ownerPid;
    bool t3Active;
    int lastSearch = Environment.TickCount - 10000;
    readonly List<IntPtr> globalHooks = new List<IntPtr>();
    readonly List<IntPtr> ownerHooks = new List<IntPtr>();
    int hookedPid;
    EventProc callback;
    bool scheduled, updating;

    bool IsT3Process(int pid)
    {
        if (pid <= 0 || pid == ownPid) return false;
        if (unchecked(Environment.TickCount - processCacheAt) > 60000) { t3Processes.Clear(); processCacheAt = Environment.TickCount; }
        bool known;
        if (t3Processes.TryGetValue(pid, out known)) return known;
        bool match = false;
        try
        {
            using (var p = Process.GetProcessById(pid))
            {
                string name = p.ProcessName;
                match = name.StartsWith("T3 Code", StringComparison.OrdinalIgnoreCase) ||
                        name.StartsWith("t3code", StringComparison.OrdinalIgnoreCase);
            }
        }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        catch (System.ComponentModel.Win32Exception) { }
        t3Processes[pid] = match;
        return match;
    }

    // Fenêtre principale de T3 Code : visible, sans propriétaire, avec un titre.
    bool IsT3MainWindow(IntPtr h, int pid)
    {
        return h != IntPtr.Zero && IsWindowVisible(h) && GetWindow(h, 4 /* GW_OWNER */) == IntPtr.Zero
            && GetWindowTextLength(h) > 0 && IsT3Process(pid);
    }

    IntPtr FindT3()
    {
        IntPtr match = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr unused) {
            int pid;
            GetWindowThreadProcessId(h, out pid);
            if (!IsT3MainWindow(h, pid)) return true;
            match = h;
            return false;
        }, IntPtr.Zero);
        return match;
    }

    void SetOwner(IntPtr h)
    {
        if (h == owner) return;
        int pid = 0;
        if (h != IntPtr.Zero) GetWindowThreadProcessId(h, out pid);
        owner = h;
        ownerPid = pid;
        if (h == IntPtr.Zero) t3Active = false;
        if (pid != hookedPid)
        {
            foreach (var hook in ownerHooks) if (hook != IntPtr.Zero) UnhookWinEvent(hook);
            ownerHooks.Clear();
            hookedPid = pid;
            if (pid != 0)
            {
                // Limités au processus de T3 Code : ces deux événements sont très bavards à l'échelle du système.
                ownerHooks.Add(SetWinEventHook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_DESTROY, IntPtr.Zero, callback, (uint)pid, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS));
                ownerHooks.Add(SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, IntPtr.Zero, callback, (uint)pid, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS));
            }
        }
        if (window != null) AttachOwner(new WindowInteropHelper(window));
    }

    bool AttachOwner(WindowInteropHelper interop)
    {
        try
        {
            if (interop.Owner != owner) interop.Owner = owner;
            return true;
        }
        catch (ArgumentException) { }                       // Fenêtre fermée pendant la recherche.
        catch (System.ComponentModel.Win32Exception) { }
        catch (InvalidOperationException) { }
        owner = IntPtr.Zero; ownerPid = 0; t3Active = false;
        return false;
    }

    bool MeasureOwner(out RECT frame, out double scale)
    {
        frame = new RECT();
        scale = 0;
        if (owner == IntPtr.Zero) return false;
        scale = GetDpiForWindow(owner) / 96.0;
        // Bornes visibles exactes (sans l'ombre invisible de Windows 11) ; repli sur GetWindowRect.
        bool exact = DwmGetWindowAttribute(owner, DWMWA_EXTENDED_FRAME_BOUNDS, out frame, Marshal.SizeOf(typeof(RECT))) == 0
            && frame.Right > frame.Left;
        if (!exact && !GetWindowRect(owner, out frame)) return false;
        return scale > 0 && frame.Right > frame.Left;
    }

    void SchedulePosition()
    {
        if (scheduled || exiting) return;
        scheduled = true;
        Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(delegate {
            scheduled = false;
            Update();
        }));
    }

    void Update()
    {
        if (exiting || updating) return;
        updating = true;
        try { UpdateCore(); }
        finally { updating = false; }
    }

    void UpdateCore()
    {
        IntPtr fg = GetForegroundWindow();
        int fgPid = 0;
        if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);

        if (owner != IntPtr.Zero && !IsWindow(owner)) SetOwner(IntPtr.Zero);
        // La fenêtre T3 Code active devient la référence (cas de plusieurs fenêtres).
        if (fg != owner && fgPid != ownPid && IsT3MainWindow(fg, fgPid)) SetOwner(fg);
        if (owner == IntPtr.Zero && unchecked(Environment.TickCount - lastSearch) >= 1000)
        {
            lastSearch = Environment.TickCount;
            SetOwner(FindT3());
        }

        // Garde-fou du premier plan : seule T3 Code (ou notre propre panneau, ouvert depuis T3 Code)
        // peut garder la pastille visible. Toute autre application la cache immédiatement.
        if (fgPid != ownPid || fg == IntPtr.Zero)
            t3Active = owner != IntPtr.Zero && fg != IntPtr.Zero && fgPid == ownerPid;

        RECT frame = new RECT();
        double scale = 0;
        bool show = t3Active && owner != IntPtr.Zero && IsWindowVisible(owner) && !IsIconic(owner)
            && MeasureOwner(out frame, out scale) && (frame.Right - frame.Left) / scale >= MinOwnerWidthDip;
        if (!show) { HidePill(); return; }
        ShowPill(frame, scale);
    }

    void HidePill()
    {
        if (popup != null && popup.IsOpen) popup.IsOpen = false;
        if (window == null) return;
        IntPtr hwnd = new WindowInteropHelper(window).Handle;
        if (window.IsVisible) window.Hide();
        if (hwnd != IntPtr.Zero && IsWindowVisible(hwnd)) ShowWindow(hwnd, SW_HIDE);
    }

    void ShowPill(RECT frame, double scale)
    {
        if (window == null) CreateWindow();
        var interop = new WindowInteropHelper(window);
        IntPtr hwnd = interop.EnsureHandle();
        if (!AttachOwner(interop)) { HidePill(); return; }
        int style = GetWindowLong(hwnd, GWL_EXSTYLE);
        int wanted = (style | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW;
        if (style != wanted) SetWindowLong(hwnd, GWL_EXSTYLE, wanted);

        bool wasVisible = IsWindowVisible(hwnd);
        window.UpdateLayout();
        PlaceAt(hwnd, frame, scale, wasVisible);
        if (wasVisible) return;
        if (!window.IsVisible) window.Show();
        if (!IsWindowVisible(hwnd)) ShowWindow(hwnd, SW_SHOWNA);
        // Juste au-dessus de T3 Code, sans l'activer ni lui voler le focus.
        SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
        window.UpdateLayout();
        PlaceAt(hwnd, frame, scale, true);
    }

    void PlaceAt(IntPtr hwnd, RECT frame, double scale, bool visible)
    {
        RECT current;
        if (!GetWindowRect(hwnd, out current)) return;
        int width = current.Right - current.Left, height = current.Bottom - current.Top;
        if (!visible)
        {
            // Avant le premier affichage, la taille du HWND n'est pas encore celle du contenu.
            window.Measure(new Size(Double.PositiveInfinity, Double.PositiveInfinity));
            width = (int)Math.Round(window.DesiredSize.Width * scale);
            height = (int)Math.Round(window.DesiredSize.Height * scale);
        }
        // leftDip = ext.Right / scale - RightOffsetDip - largeur ; centre vertical à IconCenterDip.
        int x = frame.Right - (int)Math.Round(RightOffsetDip * scale) - width;
        int y = frame.Top + (int)Math.Round(IconCenterDip * scale - height / 2.0);
        if (current.Left == x && current.Top == y) return;
        SetWindowPos(hwnd, IntPtr.Zero, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        if (popup != null && popup.IsOpen) PlacePopover();
    }

    void OnWinEvent(IntPtr hook, uint kind, IntPtr h, int obj, int child, uint thread, uint time)
    {
        if (exiting) return;
        if (kind == EVENT_SYSTEM_FOREGROUND) { Update(); return; }   // Immédiat : cache la pastille au changement d'application.
        if (h != owner || obj != 0 || child != 0) return;
        if (kind == EVENT_OBJECT_DESTROY) SetOwner(IntPtr.Zero);
        Update();
    }

    void Start(bool test)
    {
        smoke = test;
        startItem = menu.Items.Add("Démarrer", null, delegate { Command("apply"); });
        stopItem = menu.Items.Add("Décharger GPU", null, delegate { Command("stop"); });
        pauseItem = menu.Items.Add("Mode Pause (jeu)", null, Pause);
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("Quitter", null, delegate { Shutdown(); });
        tray.ContextMenuStrip = menu;
        CreateWindow();
        tray.Visible = true;
        callback = OnWinEvent;
        globalHooks.Add(SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, callback, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS));
        globalHooks.Add(SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, IntPtr.Zero, callback, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS));
        track.Tick += delegate { Update(); };   // Filet de sécurité toutes les 200 ms.
        poll.Tick += delegate { Refresh(); };
        track.Start();
        poll.Start();
        Update();
        Refresh();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        exiting = true;
        track.Stop();
        poll.Stop();
        foreach (var hook in globalHooks) if (hook != IntPtr.Zero) UnhookWinEvent(hook);
        foreach (var hook in ownerHooks) if (hook != IntPtr.Zero) UnhookWinEvent(hook);
        if (popup != null) popup.IsOpen = false;
        if (window != null) window.Hide();
        http.Dispose();
        tray.Visible = false;
        var icon = tray.Icon;
        tray.Dispose();
        if (icon != null) icon.Dispose();
        menu.Dispose();
        base.OnExit(e);
    }
}
