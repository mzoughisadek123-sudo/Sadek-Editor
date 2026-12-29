# Sadek Editor "I'm watching you" bubble.
# A tiny always-on-top window that never takes focus and lets every click pass through it, so it
# can't get in the way of the timeline. Each line read from stdin is JSON: {"text": "...", "emoji": "..."}.
# It appears in the corner of the screen farthest from the mouse, fades in, waits, fades out.
# Started once by the panel; it exits when the panel closes its stdin.
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms
Add-Type @"
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
public static class SceWin {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
}
// Reads stdin on its own thread so the window keeps drawing while it waits.
public static class SceIn {
  public static ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();
  public static volatile bool Ended = false;
  public static void Start() {
    var t = new Thread(() => {
      try {
        var r = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        string line;
        while ((line = r.ReadLine()) != null) Lines.Enqueue(line);
      } catch { }
      Ended = true;
    });
    t.IsBackground = true;
    t.Start();
  }
}
"@

$w = New-Object System.Windows.Window
$w.WindowStyle = 'None'
$w.AllowsTransparency = $true
$w.Background = [System.Windows.Media.Brushes]::Transparent
$w.Topmost = $true
$w.ShowActivated = $false
$w.ShowInTaskbar = $false
$w.Focusable = $false
$w.SizeToContent = 'WidthAndHeight'
$w.Opacity = 0
$w.Left = -2000
$w.Top = -2000

$card = New-Object System.Windows.Controls.Border
$card.CornerRadius = 14
$card.Padding = '14,10,16,10'
$card.Background = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromArgb(242, 23, 22, 19))
$card.BorderBrush = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromArgb(110, 255, 210, 63))
$card.BorderThickness = 1
$shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
$shadow.BlurRadius = 18; $shadow.ShadowDepth = 3; $shadow.Opacity = 0.45
$card.Effect = $shadow
$card.Margin = 14

$row = New-Object System.Windows.Controls.StackPanel
$row.Orientation = 'Horizontal'
# The panel's mascot (headphones, wax yellow), drawn with shapes: WPF can't draw colour emoji.
$wax = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(255, 210, 63))
$face = New-Object System.Windows.Controls.Canvas
$face.Width = 34; $face.Height = 34
$face.Margin = '0,0,12,0'
$face.VerticalAlignment = 'Center'
function Add-Shape($shape) { [void]$face.Children.Add($shape) }
$head = New-Object System.Windows.Shapes.Ellipse
$head.Width = 26; $head.Height = 26; $head.Stroke = $wax; $head.StrokeThickness = 2
[System.Windows.Controls.Canvas]::SetLeft($head, 4); [System.Windows.Controls.Canvas]::SetTop($head, 6)
Add-Shape $head
$script:eyes = @()
foreach ($x in 11.2, 19.2) {
  $e = New-Object System.Windows.Shapes.Ellipse
  $e.Width = 3.6; $e.Height = 5; $e.Fill = $wax
  [System.Windows.Controls.Canvas]::SetLeft($e, $x); [System.Windows.Controls.Canvas]::SetTop($e, 13)
  Add-Shape $e
  $script:eyes += $e
}
$smile = New-Object System.Windows.Shapes.Path
$smile.Data = [System.Windows.Media.Geometry]::Parse("M 12,23 Q 17,27 22.5,22")
$smile.Stroke = $wax; $smile.StrokeThickness = 1.8; $smile.StrokeStartLineCap = 'Round'; $smile.StrokeEndLineCap = 'Round'
Add-Shape $smile
$band = New-Object System.Windows.Shapes.Path
$band.Data = [System.Windows.Media.Geometry]::Parse("M 1.5,18 C 1.5,-2 32.5,-2 32.5,18")
$band.Stroke = $wax; $band.StrokeThickness = 2; $band.StrokeStartLineCap = 'Round'; $band.StrokeEndLineCap = 'Round'
Add-Shape $band
foreach ($x in 0, 30.5) {
  $cup = New-Object System.Windows.Shapes.Rectangle
  $cup.Width = 3.5; $cup.Height = 9; $cup.RadiusX = 1.6; $cup.RadiusY = 1.6; $cup.Fill = $wax
  [System.Windows.Controls.Canvas]::SetLeft($cup, $x); [System.Windows.Controls.Canvas]::SetTop($cup, 15)
  Add-Shape $cup
}
$col = New-Object System.Windows.Controls.StackPanel
$col.VerticalAlignment = 'Center'
$title = New-Object System.Windows.Controls.TextBlock
$title.Text = 'SADEK EDITOR IS WATCHING'
$title.FontFamily = 'Segoe UI'
$title.FontSize = 9.5
$title.FontWeight = 'SemiBold'
$title.Foreground = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(255, 210, 63))
$msg = New-Object System.Windows.Controls.TextBlock
$msg.FontFamily = 'Segoe UI'
$msg.FontSize = 13.5
$msg.MaxWidth = 300
$msg.TextWrapping = 'Wrap'
$msg.Margin = '0,2,0,0'
$msg.Foreground = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(243, 240, 231))
[void]$col.Children.Add($title)
[void]$col.Children.Add($msg)
[void]$row.Children.Add($face)
[void]$row.Children.Add($col)
$card.Child = $row
$w.Content = $card

# Click-through, never activated, not in Alt+Tab.
$w.Add_SourceInitialized({
  if ($env:SCE_OVERLAY_NOEX) { return }
  $h = (New-Object System.Windows.Interop.WindowInteropHelper $w).Handle
  $ex = [SceWin]::GetWindowLong($h, -20)
  [void][SceWin]::SetWindowLong($h, -20, ($ex -bor 0x20 -bor 0x80 -bor 0x08000000 -bor 0x80000))
})

$script:hideAt = $null
$script:pending = $null

$script:target = 0.0
function Fade($to, $ms) { $script:target = [double]$to }

function Show-Bubble($item) {
  $msg.Text = [string]$item.text
  $w.UpdateLayout()
  # The corner of the mouse's screen that is farthest from the mouse.
  $p = [System.Windows.Forms.Cursor]::Position
  $screen = [System.Windows.Forms.Screen]::FromPoint($p)
  $wa = $screen.WorkingArea
  $src = [System.Windows.PresentationSource]::FromVisual($w)
  $sx = 1.0; $sy = 1.0
  if ($src) { $sx = $src.CompositionTarget.TransformFromDevice.M11; $sy = $src.CompositionTarget.TransformFromDevice.M22 }
  $ww = $w.ActualWidth; $wh = $w.ActualHeight
  $left = if (($p.X - $wa.Left) -gt ($wa.Right - $p.X)) { $wa.Left * $sx + 8 } else { $wa.Right * $sx - $ww - 8 }
  $top = if (($p.Y - $wa.Top) -gt ($wa.Bottom - $p.Y)) { $wa.Top * $sy + 8 } else { $wa.Bottom * $sy - $wh - 8 }
  $w.Left = $left
  $w.Top = $top
  # The eyes look toward the mouse: it really is watching.
  $dx = if (($p.X - $wa.Left) -gt ($wa.Right - $p.X)) { 1.6 } else { -1.6 }
  $dy = if (($p.Y - $wa.Top) -gt ($wa.Bottom - $p.Y)) { 1.2 } else { -1.2 }
  [System.Windows.Controls.Canvas]::SetLeft($script:eyes[0], 11.2 + $dx); [System.Windows.Controls.Canvas]::SetTop($script:eyes[0], 13 + $dy)
  [System.Windows.Controls.Canvas]::SetLeft($script:eyes[1], 19.2 + $dx); [System.Windows.Controls.Canvas]::SetTop($script:eyes[1], 13 + $dy)
  if ($env:SCE_OVERLAY_LOG) { "show left=$left top=$top w=$ww h=$wh mouse=$($p.X),$($p.Y) scale=$sx wa=$wa" | Out-File -Append -Encoding utf8 $env:SCE_OVERLAY_LOG }
  Fade 1 260
  $ms = 2600 + [Math]::Min(2400, $msg.Text.Length * 40)
  $script:hideAt = (Get-Date).AddMilliseconds($ms)
}

[SceIn]::Start()
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(30)
$timer.Add_Tick({
 try {
  $line = $null
  if ([SceIn]::Lines.TryDequeue([ref]$line)) {
    try { Show-Bubble ($line | ConvertFrom-Json) } catch { if ($env:SCE_OVERLAY_LOG) { "error: $_" | Out-File -Append -Encoding utf8 $env:SCE_OVERLAY_LOG } }
  } elseif ([SceIn]::Ended -and $w.Opacity -le 0.01) { $w.Close(); return }
  $o = $w.Opacity
  if ([Math]::Abs($o - $script:target) -gt 0.01) {
    $step = if ($script:target -gt $o) { 0.14 } else { -0.08 }
    $w.Opacity = [Math]::Max([double]0.0, [Math]::Min([double]1.0, [double]($o + $step)))
  }
  if ($script:logged -ne $true -and $w.Opacity -ge 0.99 -and $env:SCE_OVERLAY_LOG) {
    $script:logged = $true
    "visible=$($w.IsVisible) opacity=$($w.Opacity) left=$($w.Left) top=$($w.Top)" | Out-File -Append -Encoding utf8 $env:SCE_OVERLAY_LOG
  }
  if ($script:hideAt -and (Get-Date) -gt $script:hideAt) {
    $script:hideAt = $null
    Fade 0 420
  }
 } catch { if ($env:SCE_OVERLAY_LOG) { "tick error: $_ at $($_.InvocationInfo.ScriptLineNumber)" | Out-File -Append -Encoding utf8 $env:SCE_OVERLAY_LOG } }
})
$w.Add_Closed({ $timer.Stop(); [System.Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown() })
$w.Show()
$timer.Start()
[System.Windows.Threading.Dispatcher]::Run()
