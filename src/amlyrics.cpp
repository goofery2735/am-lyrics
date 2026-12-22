// Apple Music lyrics swap. Loaded into AppleMusic.exe by the Windhawk loader mod.
// It lays its own lyrics page (am-lyrics/page, deployed to %PUBLIC%\AMLyrics\page and
// served as https://amlyrics.local/) over Apple's own lyrics block (LyricsHostView >
// HostRoot) and fades Apple's lyrics out underneath. It needs no PC host: this DLL reads the
// song, its position and Apple Music's sound from inside Apple Music and posts them to the
// page, and lists Apple's saved lyric files for it. The page fetches the lyrics itself.
// Touch C:\Users\Public\AMLyrics\dump.flag to write each Apple window's UI tree to
// tree-<window>.txt in the same folder.

#include <windows.h>
#include <winstring.h>
#include <inspectable.h>
#include <tlhelp32.h>
#include <mmdeviceapi.h>
#include <audiopolicy.h>
#include <endpointvolume.h>
#undef GetCurrentTime

// The mingw headers only name this one (endpointvolume.h); its layout is Windows' own.
struct IAudioMeterInformation : public IUnknown {
    virtual HRESULT STDMETHODCALLTYPE GetPeakValue(float* peak) = 0;
    virtual HRESULT STDMETHODCALLTYPE GetMeteringChannelCount(UINT* count) = 0;
    virtual HRESULT STDMETHODCALLTYPE GetChannelsPeakValues(UINT32 count, float* peaks) = 0;
    virtual HRESULT STDMETHODCALLTYPE QueryHardwareSupport(DWORD* mask) = 0;
};
__CRT_UUID_DECL(IAudioMeterInformation, 0xC02216F6, 0x8C67, 0x4B5B, 0x9D, 0x00, 0xD0, 0x08, 0xE7, 0x3E, 0x00, 0x64)

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Composition.h>
#include <winrt/Microsoft.UI.Xaml.h>
#include <winrt/Microsoft.UI.Xaml.Automation.h>
#include <winrt/Microsoft.UI.Xaml.Automation.Peers.h>
#include <winrt/Microsoft.UI.Xaml.Automation.Provider.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Microsoft.UI.Xaml.Hosting.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Microsoft.UI.Xaml.Data.h>
#include <winrt/Microsoft.UI.Xaml.Controls.Primitives.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>
#include <winrt/Windows.UI.h>
#include <winrt/Windows.ApplicationModel.Core.h>
#include <winrt/Windows.Media.h>
#include <winrt/Windows.Media.Control.h>

namespace Xaml = winrt::Microsoft::UI::Xaml;
namespace MediaControl = winrt::Windows::Media::Control;
namespace Dispatching = winrt::Microsoft::UI::Dispatching;
namespace Json = winrt::Windows::Data::Json;

namespace {

// %PUBLIC%\AMLyrics (C:\Users\Public\AMLyrics on most PCs): set once in AmlStart, before
// anything logs. Fixed arrays, so the crash recorder can use them without the heap.
wchar_t kFolder[MAX_PATH];
wchar_t kLogPath[MAX_PATH];
wchar_t kOldLogPath[MAX_PATH];
wchar_t kPageFolder[MAX_PATH];

void FillPaths() {
    wchar_t pub[MAX_PATH - 40];
    DWORD length = GetEnvironmentVariableW(L"PUBLIC", pub, MAX_PATH - 40);
    if (!length || length >= MAX_PATH - 40) wcscpy(pub, L"C:\\Users\\Public");
    swprintf(kFolder, MAX_PATH, L"%ls\\AMLyrics", pub);
    swprintf(kLogPath, MAX_PATH, L"%ls\\amlyrics.log", kFolder);
    swprintf(kOldLogPath, MAX_PATH, L"%ls\\amlyrics.old.log", kFolder);
    swprintf(kPageFolder, MAX_PATH, L"%ls\\page", kFolder);
}
// The log is moved to amlyrics.old.log once it passes this size, so the two together stay
// under about 2 MB.
constexpr ULONGLONG kLogCap = 1024 * 1024;

std::mutex g_logLock;
std::atomic<bool> g_stopping{false};
std::atomic<int> g_queued{0};  // UI work and web view set-ups not finished yet: unload waits for 0
std::atomic<int> g_rounds{0};  // attach rounds queued and not run yet
HANDLE g_worker = nullptr;
HANDLE g_fileWorker = nullptr;
HANDLE g_quit = nullptr;

// Appends one finished line. No lock and no heap, so the crash recorder can use it too.
void WriteLogLine(const wchar_t* line, int length) {
    HANDLE file = CreateFileW(kLogPath, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    char bytes[4096];
    int count = WideCharToMultiByte(CP_UTF8, 0, line, length, bytes, sizeof bytes, nullptr, nullptr);
    if (count > 0) {
        DWORD written = 0;
        WriteFile(file, bytes, static_cast<DWORD>(count), &written, nullptr);
    }
    CloseHandle(file);
}

void Log(const std::wstring& text) {
    std::lock_guard lock(g_logLock);
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (GetFileAttributesExW(kLogPath, GetFileExInfoStandard, &data) &&
        ((static_cast<ULONGLONG>(data.nFileSizeHigh) << 32) | data.nFileSizeLow) > kLogCap)
        MoveFileExW(kLogPath, kOldLogPath, MOVEFILE_REPLACE_EXISTING);
    SYSTEMTIME now;
    GetLocalTime(&now);
    wchar_t line[1100];
    int length = swprintf(line, 1100, L"%02d:%02d:%02d.%03d %.1000ls\r\n", now.wHour, now.wMinute, now.wSecond,
                          now.wMilliseconds, text.c_str());
    if (length > 0) WriteLogLine(line, length);
}

std::wstring Hex(int32_t value) {
    wchar_t buffer[16];
    swprintf(buffer, 16, L"0x%08x", static_cast<uint32_t>(value));
    return buffer;
}

// Runs work on the UI thread and keeps count, so AmlStop can wait for queued work to drain.
template <typename F>
bool RunOnUi(const Dispatching::DispatcherQueue& queue, F&& work) {
    if (g_stopping) return false;
    ++g_queued;
    bool ok = queue.TryEnqueue([work = std::forward<F>(work)]() mutable {
        if (!g_stopping) {
            try {
                work();
            } catch (const winrt::hresult_error& error) {
                Log(L"UI work failed " + Hex(error.code()) + L" " + std::wstring(error.message()));
            } catch (...) {
                Log(L"UI work failed (unknown)");
            }
        }
        --g_queued;
    });
    if (!ok) --g_queued;
    return ok;
}

// ---- tree dump ----------------------------------------------------------------------

std::wstring Clip(std::wstring text, size_t max = 60) {
    for (auto& c : text)
        if (c == L'\n' || c == L'\r' || c == L'\t') c = L' ';
    if (text.size() > max) text = text.substr(0, max) + L"...";
    return text;
}

void DumpNode(const Xaml::DependencyObject& node, int depth, FILE* out, int& count) {
    if (!node || depth > 120 || count > 40000) return;
    ++count;
    std::wstring line(depth, L' ');
    line += winrt::get_class_name(node).c_str();
    if (auto fe = node.try_as<Xaml::FrameworkElement>()) {
        if (!fe.Name().empty()) line += L" #" + std::wstring(fe.Name());
        auto automationId = Xaml::Automation::AutomationProperties::GetAutomationId(fe);
        if (!automationId.empty()) line += L" aid=" + std::wstring(automationId);
        auto automationName = Xaml::Automation::AutomationProperties::GetName(fe);
        if (!automationName.empty()) line += L" an=\"" + Clip(std::wstring(automationName)) + L"\"";
        if (auto text = fe.try_as<Xaml::Controls::TextBlock>())
            line += L" text=\"" + Clip(std::wstring(text.Text())) + L"\"";
        wchar_t size[96];
        try {
            auto origin = fe.TransformToVisual(nullptr).TransformPoint({0, 0});
            swprintf(size, 96, L" [%.0f,%.0f %.0fx%.0f]", origin.X, origin.Y, fe.ActualWidth(),
                     fe.ActualHeight());
        } catch (...) {
            swprintf(size, 96, L" [? %.0fx%.0f]", fe.ActualWidth(), fe.ActualHeight());
        }
        line += size;
        if (fe.Visibility() != Xaml::Visibility::Visible) line += L" COLLAPSED";
        if (fe.Opacity() < 0.99) {
            swprintf(size, 96, L" op=%.2f", fe.Opacity());
            line += size;
        }
        if (auto toggle = fe.try_as<Xaml::Controls::Primitives::ToggleButton>()) {
            auto checked = toggle.IsChecked();
            line += toggle.IsEnabled() ? L" enabled" : L" DISABLED";
            line += checked && checked.Value() ? L" checked" : L" unchecked";
        }
        if (int column = Xaml::Controls::Grid::GetColumn(fe)) line += L" col=" + std::to_wstring(column);
        if (int span = Xaml::Controls::Grid::GetColumnSpan(fe); span != 1) line += L" span=" + std::to_wstring(span);
        if (auto grid = fe.try_as<Xaml::Controls::Grid>(); grid && grid.ColumnDefinitions().Size()) {
            line += L" columns=";
            for (auto column : grid.ColumnDefinitions()) {
                auto width = column.Width();
                swprintf(size, 96, L"%.4g%ls(%.0f) ", width.Value,
                         width.GridUnitType == Xaml::GridUnitType::Star ? L"*" : width.GridUnitType == Xaml::GridUnitType::Auto ? L"auto" : L"px",
                         column.ActualWidth());
                line += size;
            }
        }
        for (auto group : Xaml::VisualStateManager::GetVisualStateGroups(fe)) {
            line += L" {" + std::wstring(group.Name()) + L"=" + (group.CurrentState() ? std::wstring(group.CurrentState().Name()) : L"-") + L" of";
            for (auto state : group.States()) line += L" " + std::wstring(state.Name());
            line += L"}";
        }
    }
    fwprintf(out, L"%ls\n", line.c_str());
    int children = Xaml::Media::VisualTreeHelper::GetChildrenCount(node);
    for (int i = 0; i < children; ++i)
        DumpNode(Xaml::Media::VisualTreeHelper::GetChild(node, i), depth + 1, out, count);
}

void DumpTree(const Xaml::Window& window, const std::wstring& name) {
    std::wstring path = std::wstring(kFolder) + L"\\tree-" + name + L".txt";
    FILE* out = _wfopen(path.c_str(), L"w, ccs=UTF-8");
    if (!out) return;
    int count = 0;
    DumpNode(window.Content(), 0, out, count);
    for (auto popup : Xaml::Media::VisualTreeHelper::GetOpenPopups(window)) {
        fwprintf(out, L"== popup\n");
        DumpNode(popup.Child(), 1, out, count);
    }
    fclose(out);
    Log(name + L": tree dumped, " + std::to_wstring(count) + L" nodes");
}

// ---- lyrics swap -----------------------------------------------------------------------

constexpr wchar_t kViewName[] = L"AmlLyricsWebView";

// Apple's own clock: each lyric line's model announces IsCurrent when the line changes,
// then IsPlaying / ActiveWordId for the line that just started. Those moments are sent to
// the page, which lines its clock up with Apple's.
struct LineState {
    std::wstring text;
    double currentAt = -1;  // when this line last announced IsCurrent (as true, where readable)
    double sentAt = -1;
    bool trusted = false;   // IsCurrent's value was read, so currentAt is a real start
};
// Held loosely: a firm reference kept Apple's line objects alive after Apple dropped them.
struct LineWatch {
    winrt::weak_ref<Xaml::Data::INotifyPropertyChanged> model;
    void* identity = nullptr;  // only compared, never used
    winrt::event_token token{};
};

void Unwatch(LineWatch& watch) {
    if (!watch.token.value) return;
    try {
        if (auto model = watch.model.get()) model.PropertyChanged(watch.token);
    } catch (...) {
    }
    watch.token = {};
}

struct WindowCtx;

// One per web view: whether its page is really running. Apple's lyrics are only hidden while
// it is. Touched only on the window's own UI thread.
struct PageState {
    std::weak_ptr<WindowCtx> ctx;
    winrt::Microsoft::Web::WebView2::Core::CoreWebView2 core{nullptr};
    winrt::event_token navigation{}, newWindow{}, message{}, failure{};
    double startedAt = 0;  // NowMs, when the web view was made
    double readyAt = 0;    // NowMs, when the page said hello
    bool ready = false;    // the page has started and is showing something
    bool failed = false;   // it could not start, or its browser process died
    bool closed = false;   // we have let go of it
};

// One per Apple lyrics block we cover: the side panel, and the full-screen player's.
struct Slot {
    winrt::weak_ref<Xaml::FrameworkElement> lyricsView;  // Apple's LyricsHostView
    winrt::weak_ref<Xaml::Controls::WebView2> view;
    std::shared_ptr<PageState> page;
    winrt::weak_ref<Xaml::UIElement> apple;               // Apple's own lyrics, faded out
    std::vector<LineWatch> lines;
    // The line last posted to the page as started. When IsCurrent's value cannot be read,
    // the same line announcing again is that line ending, not starting.
    std::shared_ptr<std::shared_ptr<LineState>> lastSent = std::make_shared<std::shared_ptr<LineState>>();
};

// The full-screen player's layout. Apple shuts its lyrics side and greys the Lyrics button
// out for a song it has no lyrics for; FollowSide opens them for our page's lyrics or notice.
struct Side {
    winrt::weak_ref<Xaml::Controls::Control> player;  // Apple's FullScreenPlayerView
    winrt::weak_ref<Xaml::Controls::Primitives::ToggleButton> button;
    winrt::weak_ref<Xaml::VisualStateGroup> panes;    // its layouts: Default, LyricsViewOpen
    winrt::event_token enabledToken{}, clickToken{}, paneToken{};
    bool ours = false;      // the button is on because of us, not Apple
    bool open = false;      // the lyrics side is open, or sliding open
    double movedAt = 0;     // when a slide last started (NowMs)
    bool wasOpen = false;   // it was when we last looked
    std::atomic<bool> queued{false};
};

// The full-screen player's cover, with rounder corners than Apple gives it (8 px at 800).
struct RoundArt {
    winrt::weak_ref<Xaml::FrameworkElement> art;         // Apple's ArtworkImage
    winrt::weak_ref<Xaml::Controls::Border> outline;     // the thin line around it
    Xaml::CornerRadius outlineWas{};
    winrt::event_token sizeToken{};
    bool gaveUp = false;  // it failed once: leave the cover alone
};

// One per Apple window (main, full-screen player, ...). Everything except the two flags is
// touched only on that window's own UI thread.
struct WindowCtx : std::enable_shared_from_this<WindowCtx> {
    std::wstring name;
    Xaml::Window window{nullptr};
    Dispatching::DispatcherQueue queue{nullptr};
    std::vector<Slot> slots;
    // A loaded web view whose Apple block was thrown away (Apple rebuilds the panel now and
    // then). The next block reuses it, so the page keeps running instead of loading again.
    Xaml::Controls::WebView2 spare{nullptr};
    std::shared_ptr<PageState> sparePage;
    double spareAt = 0;    // NowMs, when it was set aside
    double searchAt = 0;   // NowMs: the window is not searched for Apple's lyrics before then
    int pageFailures = 0;  // pages that failed in a row
    double coverAt = 0;    // NowMs: Apple's lyrics are left alone until then after a failure
    Side side;
    RoundArt cover;
    size_t lastFound = 0;
    int failures = 0;    // attach rounds failed in a row
    int skipRounds = 0;  // rounds left to sit out after a failure
    std::atomic<bool> retired{false};   // gone from Apple's store: detach, then forget
    std::atomic<bool> detached{false};  // nothing of ours is left in this window
};

// WinUI's interop interface for a window's HWND (microsoft.ui.xaml.window.h).
std::mutex g_windowsLock;
std::vector<std::shared_ptr<WindowCtx>> g_windows;
std::atomic<bool> g_warnedConfig{false};
std::atomic<bool> g_loggedReadable{false};

Xaml::FrameworkElement FindNamed(const Xaml::DependencyObject& node, std::wstring_view name,
                                 int depth = 0) {
    if (!node || depth > 80) return nullptr;
    if (auto fe = node.try_as<Xaml::FrameworkElement>(); fe && fe.Name() == name) return fe;
    int children = Xaml::Media::VisualTreeHelper::GetChildrenCount(node);
    for (int i = 0; i < children; ++i)
        if (auto found = FindNamed(Xaml::Media::VisualTreeHelper::GetChild(node, i), name, depth + 1))
            return found;
    return nullptr;
}

std::wstring LocalAppData() {
    wchar_t buffer[MAX_PATH];
    DWORD length = GetEnvironmentVariableW(L"LOCALAPPDATA", buffer, MAX_PATH);
    return length && length < MAX_PATH ? std::wstring(buffer, length) : std::wstring{};
}

// The page: am-lyrics/page, put in kPageFolder by SETUP.bat (or sync-page.py) and served from there under a
// made-up address of its own, so it is a normal web page (fonts, workers, its own storage)
// without any server.
constexpr wchar_t kPageHost[] = L"amlyrics.local";
constexpr wchar_t kPageOrigin[] = L"https://amlyrics.local/";
constexpr wchar_t kPageUrl[] = L"https://amlyrics.local/index.html";

bool PageDeployed() {
    return GetFileAttributesW((std::wstring(kPageFolder) + L"\\index.html").c_str()) != INVALID_FILE_ATTRIBUTES;
}

double NowMs() {
    LARGE_INTEGER count, frequency;
    QueryPerformanceCounter(&count);
    QueryPerformanceFrequency(&frequency);
    return count.QuadPart * 1000.0 / frequency.QuadPart;
}

// Milliseconds since 1970: the page's Date.now(), so it can place our readings on its clock.
double EpochMs() {
    FILETIME ft;
    GetSystemTimePreciseAsFileTime(&ft);
    ULONGLONG ticks = (static_cast<ULONGLONG>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
    return (static_cast<double>(ticks) - 116444736000000000.0) / 10000.0;
}

std::wstring JsonString(const std::wstring& text) {
    return std::wstring(Json::JsonValue::CreateStringValue(text).Stringify());
}

std::wstring Num(double value) {
    wchar_t buffer[48];
    swprintf(buffer, 48, L"%.17g", value);
    return buffer;
}

// Posts to one page. UI thread only.
void PostTo(const Xaml::Controls::WebView2& view, const std::wstring& json) {
    if (!view) return;
    if (auto core = view.CoreWebView2()) core.PostWebMessageAsJson(json);
}

// The latest media reading, so a page that has just loaded gets it at once.
std::mutex g_mediaLock;
std::wstring g_mediaJson;
// Sound readings are sent every 15 ms until this time (NowMs), while the page's clock waits
// for Apple Music's sound to come back after a seek, skip or resume.
std::atomic<double> g_listenUntil{0};

// Work a page asked for that reads files: done on the worker thread, answered on the UI thread.
struct FileRequest {
    winrt::weak_ref<Xaml::Controls::WebView2> view;
    Dispatching::DispatcherQueue queue{nullptr};
    double id = 0;
    bool list = true;  // false: read one file
    std::wstring path;
};
std::mutex g_requestLock;
std::deque<FileRequest> g_requests;
HANDLE g_fileWake = nullptr;    // a file request arrived: the file worker answers at once
HANDLE g_listenWake = nullptr;  // the page wants sound readings: the worker speeds up at once

// Letters only, lower case: Apple puts invisible word joiners between characters.
std::wstring NormLine(const std::wstring& text) {
    std::wstring out;
    for (wchar_t c : text) {
        if (iswspace(c) || c == 0x2060 || (c >= 0x200B && c <= 0x200D) || iswpunct(c)) continue;
        if (c == L'\u2019' || c == L'\u2018' || c == L'\u201C' || c == L'\u201D' || c == L'\u2026') continue;
        out += static_cast<wchar_t>(towlower(c));
    }
    return out;
}

// A tap on a line in the page presses Apple's own matching line, so Apple seeks itself.
void SeekLine(const Xaml::Controls::WebView2& view, const Json::JsonObject& message) {
    std::wstring want = NormLine(std::wstring(message.GetNamedString(L"text", L"")));
    int nth = static_cast<int>(message.GetNamedNumber(L"nth", 0));
    // Our web view sits in HostRoot, inside Apple's LyricsHostView.
    Xaml::DependencyObject node = view;
    Xaml::FrameworkElement lyricsView{nullptr};
    for (int up = 0; up < 4 && node; ++up) {
        node = Xaml::Media::VisualTreeHelper::GetParent(node);
        if (node && std::wstring_view(winrt::get_class_name(node)).ends_with(L"LyricsHostView")) {
            lyricsView = node.as<Xaml::FrameworkElement>();
            break;
        }
    }
    std::vector<Xaml::Controls::Button> matches;
    std::function<void(const Xaml::DependencyObject&, int)> walk = [&](const Xaml::DependencyObject& n, int depth) {
        if (!n || depth > 60) return;
        if (std::wstring_view(winrt::get_class_name(n)).ends_with(L"KaraokeLyricsLine")) {
            auto presenter = Xaml::Media::VisualTreeHelper::GetParent(n);
            auto button = presenter ? Xaml::Media::VisualTreeHelper::GetParent(presenter).try_as<Xaml::Controls::Button>() : nullptr;
            if (button && NormLine(std::wstring(Xaml::Automation::AutomationProperties::GetName(button))) == want)
                matches.push_back(button);
            return;
        }
        int count = Xaml::Media::VisualTreeHelper::GetChildrenCount(n);
        for (int i = 0; i < count; ++i) walk(Xaml::Media::VisualTreeHelper::GetChild(n, i), depth + 1);
    };
    if (lyricsView && !want.empty()) walk(lyricsView, 0);
    auto core = view.CoreWebView2();
    if (matches.empty()) {
        Log(L"seek: no Apple line matches, page moves the progress bar instead");
        if (core) core.PostWebMessageAsJson(L"{\"type\":\"seekMiss\"}");
        return;
    }
    auto button = matches[std::min<size_t>(std::max(nth, 0), matches.size() - 1)];
    // WinUI's own peer for the button (made once and kept by WinUI), not a second one of ours.
    auto peer = Xaml::Automation::Peers::FrameworkElementAutomationPeer::CreatePeerForElement(button);
    auto invoke = peer ? peer.GetPattern(Xaml::Automation::Peers::PatternInterface::Invoke)
                             .try_as<Xaml::Automation::Provider::IInvokeProvider>()
                       : nullptr;
    if (!invoke) {
        Log(L"seek: Apple's line cannot be pressed");
        if (core) core.PostWebMessageAsJson(L"{\"type\":\"seekMiss\"}");
        return;
    }
    invoke.Invoke();
    Log(L"seek: pressed Apple's line " + std::to_wstring(nth + 1) + L" of " + std::to_wstring(matches.size()) + L" alike");
}

// Lyrics Apple does not have (from a website) have no line of Apple's to press: move Apple's
// own progress bar instead, as the Remote host does (LCDScrubber in the main window,
// Scrubber in the full-screen player). Answers with the moment it moved.
void SeekTo(const Xaml::Controls::WebView2& view, const Json::JsonObject& message) {
    // The page's own id, echoed back exactly as sent (it is text, not a number).
    std::wstring id = message.HasKey(L"id") ? std::wstring(message.GetNamedValue(L"id").Stringify()) : L"null";
    double fraction = std::clamp(message.GetNamedNumber(L"fraction", 0), 0.0, 1.0);
    bool ok = false;
    double at = EpochMs();
    try {
        auto root = view.XamlRoot() ? view.XamlRoot().Content() : nullptr;
        Xaml::FrameworkElement scrubber = root ? FindNamed(root, L"Scrubber") : nullptr;
        if (!scrubber && root) scrubber = FindNamed(root, L"LCDScrubber");
        auto peer = scrubber ? Xaml::Automation::Peers::FrameworkElementAutomationPeer::CreatePeerForElement(scrubber) : nullptr;
        auto range = peer ? peer.GetPattern(Xaml::Automation::Peers::PatternInterface::RangeValue)
                                 .try_as<Xaml::Automation::Provider::IRangeValueProvider>()
                           : nullptr;
        if (range) {
            double before = EpochMs();
            range.SetValue(range.Minimum() + fraction * (range.Maximum() - range.Minimum()));
            at = (before + EpochMs()) / 2;
            ok = true;
        }
        Log(ok ? L"seek: moved Apple's progress bar" : L"seek: Apple's progress bar not found");
    } catch (const winrt::hresult_error& error) {
        Log(L"seek: progress bar failed " + Hex(error.code()));
    }
    PostTo(view, L"{\"type\":\"seekDone\",\"id\":" + id + L",\"ok\":" + (ok ? L"true" : L"false") + L",\"at\":" +
                     Num(at) + L"}");
}

void FollowSideSoon();
void PageReady(const std::shared_ptr<PageState>& page);

// The latest media reading, for a page that has just started or just come back.
void PostMedia(const Xaml::Controls::WebView2& view) {
    std::wstring media;
    {
        std::lock_guard lock(g_mediaLock);
        media = g_mediaJson;
    }
    if (!media.empty()) PostTo(view, media);
}

void OnPageMessage(const winrt::weak_ref<Xaml::Controls::WebView2>& weakView, const std::shared_ptr<PageState>& page,
                   const winrt::hstring& json) {
    Json::JsonObject message{nullptr};
    if (!Json::JsonObject::TryParse(json, message)) return;
    auto view = weakView.get();
    if (!view) return;
    std::wstring type(message.GetNamedString(L"type", L""));
    if (type == L"seekLine") {
        SeekLine(view, message);
    } else if (type == L"seekTo") {
        SeekTo(view, message);
    } else if (type == L"hello") {
        PostMedia(view);
        PageReady(page);
    } else if (type == L"lyrics") {
        // "loading", "ready", "none", ...: kept on the web view itself, for FollowSide.
        view.Tag(winrt::box_value(message.GetNamedString(L"status", L"")));
        FollowSideSoon();
    } else if (type == L"listen") {
        g_listenUntil = NowMs() + std::clamp(message.GetNamedNumber(L"ms", 0), 0.0, 6000.0);
        if (g_listenWake) SetEvent(g_listenWake);
    } else if (type == L"appleFiles" || type == L"appleFile") {
        FileRequest request;
        request.view = weakView;
        request.queue = view.DispatcherQueue();
        request.id = message.GetNamedNumber(L"id", 0);
        request.list = type == L"appleFiles";
        request.path = message.GetNamedString(L"path", L"");
        {
            std::lock_guard lock(g_requestLock);
            if (g_requests.size() < 32) g_requests.push_back(std::move(request));
        }
        if (g_fileWake) SetEvent(g_fileWake);
    } else if (type == L"log") {
        // At most 60 page lines a minute, whatever the page does: this runs on Apple's UI thread.
        static std::mutex rateLock;
        static double windowStart = 0;
        static int lines = 0;
        bool allowed;
        {
            std::lock_guard lock(rateLock);
            double now = NowMs();
            if (now - windowStart > 60000) windowStart = now, lines = 0;
            allowed = ++lines <= 60;
        }
        if (allowed) Log(L"page " + std::wstring(message.GetNamedString(L"text", L"")).substr(0, 600));
    }
}

// Microsoft's documented switch for a see-through web view, read when a web view starts.
// It is process-wide, so it is set only while one of ours is starting (counted, since two
// windows can start one each at once) and the earlier value is put back afterwards.
std::mutex g_envLock;
int g_envUsers = 0;
std::optional<std::wstring> g_envSaved;

struct TransparentStart {
    static constexpr wchar_t kName[] = L"WEBVIEW2_DEFAULT_BACKGROUND_COLOR";
    TransparentStart() {
        std::lock_guard lock(g_envLock);
        if (g_envUsers++ > 0) return;
        wchar_t old[64];
        DWORD length = GetEnvironmentVariableW(kName, old, 64);
        g_envSaved = length && length < 64 ? std::optional<std::wstring>(std::wstring(old, length)) : std::nullopt;
        SetEnvironmentVariableW(kName, L"00000000");
    }
    ~TransparentStart() {
        std::lock_guard lock(g_envLock);
        if (--g_envUsers > 0) return;
        SetEnvironmentVariableW(kName, g_envSaved ? g_envSaved->c_str() : nullptr);
    }
};

winrt::fire_and_forget InitView(Xaml::Controls::WebView2 view, std::shared_ptr<PageState> page) {
    ++g_queued;
    struct Done {
        ~Done() { --g_queued; }
    } done;
    try {
        namespace Core = winrt::Microsoft::Web::WebView2::Core;
        // Its own browser profile, so it never clashes with Apple's sign-in web view.
        std::wstring data = LocalAppData() + L"\\AMLyrics\\WebView2";
        std::optional<TransparentStart> transparent;
        transparent.emplace();
        auto environment = co_await Core::CoreWebView2Environment::CreateWithOptionsAsync(
            L"", winrt::hstring(data), nullptr);
        if (g_stopping || page->closed) co_return;
        co_await view.EnsureCoreWebView2Async(environment);
        transparent.reset();
        if (g_stopping || page->closed) co_return;
        view.DefaultBackgroundColor(winrt::Windows::UI::Color{0, 0, 0, 0});
        auto core = view.CoreWebView2();
        if (!core) {  // closed while it was starting
            Log(L"web view failed: it has no browser behind it");
            page->failed = true;
            co_return;
        }
        page->core = core;
        core.SetVirtualHostNameToFolderMapping(kPageHost, kPageFolder,
                                               Core::CoreWebView2HostResourceAccessKind::DenyCors);
        // Only the lyrics page, never anything it links to.
        std::wstring prefix = kPageOrigin;
        page->navigation = core.NavigationStarting([prefix](auto&&, Core::CoreWebView2NavigationStartingEventArgs const& args) {
            if (!std::wstring_view(args.Uri()).starts_with(prefix)) args.Cancel(true);
        });
        page->newWindow = core.NewWindowRequested([](auto&&, Core::CoreWebView2NewWindowRequestedEventArgs const& args) {
            args.Handled(true);
        });
        // The page's requests: press Apple's line, move the progress bar, the media reading,
        // Apple's saved lyric files, and its log lines.
        auto weak = winrt::make_weak(view);
        std::weak_ptr<PageState> weakPage = page;
        page->message = core.WebMessageReceived([weak, weakPage, prefix](auto&&, Core::CoreWebView2WebMessageReceivedEventArgs const& args) {
            if (g_stopping) return;
            try {
                if (!std::wstring_view(args.Source()).starts_with(prefix)) return;
                if (auto state = weakPage.lock()) OnPageMessage(weak, state, args.WebMessageAsJson());
            } catch (const winrt::hresult_error& error) {
                Log(L"page message failed " + Hex(error.code()));
            }
        });
        // The browser or the page crashed: the next round gives Apple's lyrics back and tries
        // again later. Helper processes (graphics, sound) are restarted by WebView2 itself.
        page->failure = core.ProcessFailed([weakPage](auto&&, Core::CoreWebView2ProcessFailedEventArgs const& args) {
            auto kind = args.ProcessFailedKind();
            if (kind != Core::CoreWebView2ProcessFailedKind::BrowserProcessExited &&
                kind != Core::CoreWebView2ProcessFailedKind::RenderProcessExited)
                return;
            if (auto state = weakPage.lock()) state->failed = true;
        });
        auto settings = core.Settings();
        settings.AreDefaultContextMenusEnabled(false);
        settings.IsZoomControlEnabled(false);
        settings.IsStatusBarEnabled(false);
        // Every update leaves the last page's files in the browser's cache. All of it is on this
        // PC already, so it is emptied once each time the mod starts. Saved lyrics stay.
        static bool emptied = false;
        if (!std::exchange(emptied, true)) {
            try {
                if (auto more = core.try_as<Core::ICoreWebView2_13>())
                    more.Profile().ClearBrowsingDataAsync(Core::CoreWebView2BrowsingDataKinds::DiskCache);
            } catch (...) {
            }
        }
        view.Source(winrt::Windows::Foundation::Uri(kPageUrl));
        Log(L"web view ready");
    } catch (const winrt::hresult_error& error) {
        Log(L"web view failed " + Hex(error.code()) + L" " + std::wstring(error.message()));
        page->failed = true;
    } catch (...) {
        Log(L"web view failed (unknown)");
        page->failed = true;
    }
}

void CollectLyricsViews(const Xaml::DependencyObject& node, std::vector<Xaml::FrameworkElement>& out,
                        int& visited, int depth = 0) {
    if (!node || depth > 120) return;
    ++visited;
    winrt::hstring clsName = winrt::get_class_name(node);
    std::wstring_view cls = clsName;
    if (cls.ends_with(L"LyricsHostView")) {
        out.push_back(node.as<Xaml::FrameworkElement>());
        return;
    }
    // No lyrics inside web views (ours, Apple's sign-in) or song-list rows, and the rows are
    // three quarters of a library page: skipping them keeps this round short.
    if (cls.ends_with(L"WebView2") || cls.ends_with(L"ListViewItem") || cls.ends_with(L"GridViewItem")) return;
    int children = Xaml::Media::VisualTreeHelper::GetChildrenCount(node);
    for (int i = 0; i < children; ++i)
        CollectLyricsViews(Xaml::Media::VisualTreeHelper::GetChild(node, i), out, visited, depth + 1);
}

// Runs one clean-up step. A window that is closing refuses some of them, and that must not
// stop the steps after it.
template <typename F>
void Quietly(F&& step) {
    try {
        step();
    } catch (...) {
    }
}

void CloseView(const Xaml::Controls::WebView2& view, const std::shared_ptr<PageState>& page) {
    if (page) {
        page->closed = true;
        if (auto core = std::exchange(page->core, nullptr)) {
            Quietly([&] { core.NavigationStarting(page->navigation); });
            Quietly([&] { core.NewWindowRequested(page->newWindow); });
            Quietly([&] { core.WebMessageReceived(page->message); });
            Quietly([&] { core.ProcessFailed(page->failure); });
        }
    }
    if (!view) return;
    Quietly([&] { view.Close(); });
    Quietly([&] {
        if (auto parent = Xaml::Media::VisualTreeHelper::GetParent(view).try_as<Xaml::Controls::Panel>()) {
            uint32_t index = 0;
            if (parent.Children().IndexOf(view, index)) parent.Children().RemoveAt(index);
        }
    });
}

void Release(Slot& slot) {
    for (auto& watch : slot.lines) Unwatch(watch);
    slot.lines.clear();
    *slot.lastSent = nullptr;
    CloseView(slot.view.get(), slot.page);
    slot.view = nullptr;
    slot.page = nullptr;
    Quietly([&] {
        if (auto apple = slot.apple.get()) {
            apple.Opacity(1);
            apple.IsHitTestVisible(true);
        }
    });
    slot.apple = nullptr;
}

Xaml::Controls::Grid HostOf(const Xaml::FrameworkElement& lyricsView) {
    if (Xaml::Media::VisualTreeHelper::GetChildrenCount(lyricsView) == 0) return nullptr;
    return Xaml::Media::VisualTreeHelper::GetChild(lyricsView, 0).try_as<Xaml::Controls::Grid>();
}

// Apple's own lyrics control can be missing when the block is first built and can be
// replaced later, so it is looked up again every round and kept faded out.
void HideApple(Slot& slot, const Xaml::Controls::Grid& host) {
    Xaml::FrameworkElement apple{nullptr};
    for (auto child : host.Children())
        if (auto fe = child.try_as<Xaml::FrameworkElement>(); fe && fe.Name() == L"RootControl") apple = fe;
    if (!apple) apple = FindNamed(host, L"RootControl");
    if (!apple) return;
    auto element = apple.as<Xaml::UIElement>();
    if (slot.apple.get() != element) slot.apple = winrt::make_weak(element);
    if (apple.Opacity() != 0) apple.Opacity(0);
    if (apple.IsHitTestVisible()) apple.IsHitTestVisible(false);
}

// The page has started: only now does it take the place of Apple's lyrics.
void PageReady(const std::shared_ptr<PageState>& page) {
    if (!page->ready) page->readyAt = NowMs();
    page->ready = true;
    auto ctx = page->ctx.lock();
    if (!ctx) return;
    for (auto& slot : ctx->slots) {
        if (slot.page != page) continue;
        if (auto lyricsView = slot.lyricsView.get())
            if (auto host = HostOf(lyricsView)) HideApple(slot, host);
    }
}

std::atomic<bool> g_warnedNoApple{false};

bool Cover(WindowCtx& ctx, const Xaml::FrameworkElement& lyricsView) {
    auto host = HostOf(lyricsView);
    if (!host) return false;
    // Only where Apple's own lyrics control is there to hide. If an Apple Music update renames
    // it, Apple's lyrics stay as they are instead of showing under ours.
    if (!FindNamed(host, L"RootControl")) {
        if (!g_warnedNoApple.exchange(true)) Log(ctx.name + L": Apple's lyrics control (RootControl) not found, leaving Apple's lyrics alone");
        return false;
    }
    // A web view left behind by an earlier build of this DLL, or one that fell out of a slot.
    for (int i = static_cast<int>(host.Children().Size()) - 1; i >= 0; --i) {
        auto child = host.Children().GetAt(i).try_as<Xaml::FrameworkElement>();
        if (!child || child.Name() != kViewName || child == ctx.spare) continue;
        if (auto old = child.try_as<Xaml::Controls::WebView2>()) {
            try {
                old.Close();
            } catch (...) {
            }
        }
        host.Children().RemoveAt(i);
    }
    Xaml::Controls::WebView2 view{nullptr};
    bool fresh = false;
    // WinUI may shut a web view down once it leaves the screen; such a one cannot be reused.
    if (ctx.spare && (!ctx.sparePage || ctx.sparePage->failed || !ctx.spare.CoreWebView2())) {
        Log(L"spare web view was shut down, making a new one");
        CloseView(ctx.spare, ctx.sparePage);
        ctx.spare = nullptr;
        ctx.sparePage = nullptr;
    }
    std::shared_ptr<PageState> page;
    if (ctx.spare) {
        view = std::exchange(ctx.spare, nullptr);
        page = std::exchange(ctx.sparePage, nullptr);
        if (auto parent = Xaml::Media::VisualTreeHelper::GetParent(view).try_as<Xaml::Controls::Panel>()) {
            uint32_t index = 0;
            if (parent.Children().IndexOf(view, index)) parent.Children().RemoveAt(index);
        }
    } else {
        if (!PageDeployed()) {
            if (!g_warnedConfig.exchange(true)) Log(L"no lyrics page in AMLyrics\\page: run SETUP.bat again");
            return false;
        }
        view = Xaml::Controls::WebView2();
        page = std::make_shared<PageState>();
        page->ctx = ctx.weak_from_this();
        page->startedAt = NowMs();
        fresh = true;
    }
    view.Name(kViewName);
    view.DefaultBackgroundColor(winrt::Windows::UI::Color{0, 0, 0, 0});
    // WinUI paints a theme-grey layer under every web view (microsoft-ui-xaml issue 6527).
    // It takes that colour from these brushes in the control's own resources and only makes
    // them if missing, so a see-through pair placed first keeps the layer invisible.
    try {
        for (auto key : {L"BrushForThemeBackgroundColor", L"BrushForThemeBackgroundColor_HC"})
            view.Resources().Insert(winrt::box_value(key),
                                    Xaml::Media::SolidColorBrush(winrt::Windows::UI::Color{0, 0, 0, 0}));
    } catch (...) {
    }
    Xaml::Controls::Grid::SetRowSpan(view, 64);
    Xaml::Controls::Grid::SetColumnSpan(view, 64);
    host.Children().Append(view);
    Slot slot;
    slot.lyricsView = winrt::make_weak(lyricsView);
    slot.view = winrt::make_weak(view);
    slot.page = page;
    // A new page has to say it is running first (PageReady): until then, and if it never
    // does, Apple's own lyrics stay.
    if (page->ready) HideApple(slot, host);
    ctx.slots.push_back(std::move(slot));
    wchar_t size[64];
    swprintf(size, 64, L" (%.0fx%.0f)", lyricsView.ActualWidth(), lyricsView.ActualHeight());
    if (!fresh) {
        Log(ctx.name + L": web view moved to Apple's new lyrics block" + size);
        PostMedia(view);  // it heard nothing while it was set aside
    } else {
        Log(ctx.name + L": web view placed over Apple's lyrics" + size);
        InitView(view, page);
    }
    return true;
}

void PostLine(const winrt::weak_ref<Xaml::Controls::WebView2>& weakView, const std::wstring& text) {
    auto view = weakView.get();
    if (!view) return;
    auto core = view.CoreWebView2();
    if (!core) return;
    core.PostWebMessageAsJson(L"{\"type\":\"appleLine\",\"text\":" + JsonString(text) + L"}");
}

// Reads a line model's IsCurrent through data binding's own lookup, where the model offers
// it. Empty when it cannot be read.
std::optional<bool> ReadIsCurrent(const winrt::Windows::Foundation::IInspectable& model) {
    try {
        auto provider = model.try_as<Xaml::Data::ICustomPropertyProvider>();
        if (!provider) return std::nullopt;
        auto property = provider.GetCustomProperty(L"IsCurrent");
        if (!property || !property.CanRead()) return std::nullopt;
        auto value = property.GetValue(model).try_as<winrt::Windows::Foundation::IReference<bool>>();
        if (!value) return std::nullopt;
        return value.Value();
    } catch (...) {
        return std::nullopt;
    }
}

// Subscribes to the change notices of every Apple lyric line under this block, once per
// line model. Apple rebuilds the lines for each song, so this runs every round.
void WatchLines(Slot& slot) {
    auto lyricsView = slot.lyricsView.get();
    if (!lyricsView || !slot.view.get()) return;
    std::vector<std::pair<Xaml::Data::INotifyPropertyChanged, std::wstring>> models;
    std::function<void(const Xaml::DependencyObject&, int)> walk = [&](const Xaml::DependencyObject& node, int depth) {
        if (!node || depth > 60) return;
        winrt::hstring clsName = winrt::get_class_name(node);
        std::wstring_view cls = clsName;
        if (cls.ends_with(L"KaraokeLyricsLine")) {
            auto fe = node.as<Xaml::FrameworkElement>();
            auto model = fe.DataContext().try_as<Xaml::Data::INotifyPropertyChanged>();
            if (!model) return;
            std::wstring text;
            auto presenter = Xaml::Media::VisualTreeHelper::GetParent(fe);
            auto button = presenter ? Xaml::Media::VisualTreeHelper::GetParent(presenter).try_as<Xaml::FrameworkElement>() : nullptr;
            if (button) text = Xaml::Automation::AutomationProperties::GetName(button);
            models.emplace_back(model, text);
            return;
        }
        if (cls.ends_with(L"WebView2")) return;
        int n = Xaml::Media::VisualTreeHelper::GetChildrenCount(node);
        for (int i = 0; i < n; ++i) walk(Xaml::Media::VisualTreeHelper::GetChild(node, i), depth + 1);
    };
    walk(lyricsView, 0);
    // Same set of lines as last round: nothing to do. A freed line's address can be handed to
    // a new one, so where a weak reference exists it must still lead to that same line.
    bool same = models.size() == slot.lines.size();
    for (size_t i = 0; same && i < models.size(); ++i) {
        const auto& watch = slot.lines[i];
        same = winrt::get_abi(models[i].first) == watch.identity;
        if (same && watch.token.value) same = watch.model.get() == models[i].first;
    }
    if (same) return;
    for (auto& watch : slot.lines) Unwatch(watch);
    slot.lines.clear();
    *slot.lastSent = nullptr;
    auto view = slot.view;
    auto lastSent = slot.lastSent;
    for (auto& [model, text] : models) {
        LineWatch watch;
        watch.identity = winrt::get_abi(model);
        try {
            watch.model = winrt::make_weak(model);
        } catch (...) {
            // No loose references on this object: keep a place for it (so the count still
            // matches next round) but do not hold or follow it.
            slot.lines.push_back(watch);
            continue;
        }
        auto line = std::make_shared<LineState>();
        line->text = text;
        watch.token = model.PropertyChanged(
            [line, view, lastSent](winrt::Windows::Foundation::IInspectable const& sender,
                                   Xaml::Data::PropertyChangedEventArgs const& args) {
                if (g_stopping) return;
                std::wstring_view name = args.PropertyName();
                double now = NowMs();
                if (name == L"IsCurrent") {
                    auto value = ReadIsCurrent(sender);
                    if (!g_loggedReadable.exchange(true))
                        Log(value ? L"Apple's line state is readable: timing uses it"
                                  : L"Apple's line state is not readable: timing guesses from order");
                    if (value && !*value) {
                        line->currentAt = -1;  // this line just ended
                        return;
                    }
                    line->currentAt = now;
                    line->trusted = value.has_value();
                } else if ((name == L"IsPlaying" || name == L"ActiveWordId") && now - line->currentAt < 60 &&
                           line->sentAt < line->currentAt && (line->trusted || *lastSent != line)) {
                    // This line just became the sung one: that moment is its start time.
                    line->sentAt = now;
                    *lastSent = line;
                    if (!line->text.empty()) PostLine(view, line->text);
                }
            });
        slot.lines.push_back(watch);
    }
    Log(L"following " + std::to_wstring(slot.lines.size()) + L" Apple lyric lines for timing");
}

constexpr double kSpareKeepMs = 120000;
constexpr double kPageStartMs = 20000;  // a page that has not said hello by then has failed

void RestoreSide(WindowCtx& ctx);

void Attach(WindowCtx& ctx) {
    // Keep slots whose Apple block and web view are both still on screen. Anything else is
    // freed, so a block that is still there gets covered again below.
    for (size_t i = ctx.slots.size(); i-- > 0;) {
        auto& slot = ctx.slots[i];
        auto lyricsView = slot.lyricsView.get();
        auto view = slot.view.get();
        if (lyricsView && view && view.XamlRoot() && lyricsView.XamlRoot()) {
            auto& page = *slot.page;
            if (!page.ready && !page.failed && NowMs() - page.startedAt > kPageStartMs) {
                Log(ctx.name + L": the lyrics page did not start in time");
                page.failed = true;
            }
            if (page.ready && !page.failed && !view.CoreWebView2()) page.failed = true;
            if (!page.failed) {
                if (page.ready) {
                    if (auto host = HostOf(lyricsView)) HideApple(slot, host);
                    if (NowMs() - page.readyAt > 60000) ctx.pageFailures = 0;
                }
                WatchLines(slot);
                continue;
            }
            // Apple's lyrics come back, and ours are tried again after 5, 10, 20 ... 160 s.
            ctx.pageFailures = std::min(ctx.pageFailures + 1, 6);
            double wait = 2500.0 * (1 << ctx.pageFailures);
            ctx.coverAt = NowMs() + wait;
            Log(ctx.name + L": lyrics page failed, Apple's lyrics are back, trying again in " +
                std::to_wstring(static_cast<int>(wait / 1000)) + L" s");
            RestoreSide(ctx);
        } else if (view && !ctx.spare && slot.page->ready && !slot.page->failed) {
            ctx.spare = view;  // keep it for the block Apple builds next
            ctx.sparePage = std::exchange(slot.page, nullptr);
            ctx.spareAt = NowMs();
            slot.view = nullptr;
        }
        Release(slot);
        ctx.slots.erase(ctx.slots.begin() + i);
    }
    // The lyrics have been closed for a while: give the page's memory back. Opening them again
    // loads a new page.
    if (ctx.spare && NowMs() - ctx.spareAt > kSpareKeepMs) {
        Log(ctx.name + L": lyrics closed for a while, web view let go");
        CloseView(ctx.spare, ctx.sparePage);
        ctx.spare = nullptr;
        ctx.sparePage = nullptr;
    }
    // Searching the whole window takes this thread many milliseconds. With the lyrics covered
    // already a new block is rare, so look for one less often.
    if (!ctx.slots.empty() && NowMs() < ctx.searchAt) return;
    ctx.searchAt = NowMs() + 3000;
    std::vector<Xaml::FrameworkElement> found;
    int visited = 0;
    if (auto content = ctx.window.Content()) CollectLyricsViews(content, found, visited);
    for (auto popup : Xaml::Media::VisualTreeHelper::GetOpenPopups(ctx.window))
        if (auto child = popup.Child()) CollectLyricsViews(child, found, visited);
    if (found.size() != ctx.lastFound) {
        ctx.lastFound = found.size();
        Log(ctx.name + L": Apple lyrics blocks now: " + std::to_wstring(found.size()));
    }
    for (auto& lyricsView : found) {
        bool covered = false;
        for (auto& slot : ctx.slots)
            if (slot.lyricsView.get() == lyricsView) covered = true;
        if (!covered && NowMs() >= ctx.coverAt) Cover(ctx, lyricsView);
    }
}

// ---- full-screen layout ------------------------------------------------------------------

constexpr wchar_t kSideOpen[] = L"LyricsViewOpen";
constexpr wchar_t kSideShut[] = L"Default";

void FollowSide(WindowCtx& ctx);

// Not at once: Apple may still be in the middle of its own change.
void FollowSideSoon(const std::shared_ptr<WindowCtx>& ctx) {
    if (!ctx || ctx->retired || ctx->side.queued.exchange(true)) return;
    if (!RunOnUi(ctx->queue, [ctx] {
            ctx->side.queued = false;
            if (!ctx->retired) FollowSide(*ctx);
        }))
        ctx->side.queued = false;
}

void FollowSideSoon() {
    std::vector<std::shared_ptr<WindowCtx>> windows;
    {
        std::lock_guard lock(g_windowsLock);
        windows = g_windows;
    }
    for (auto& ctx : windows)
        if (ctx->name == L"FullScreenPlayerWindow") FollowSideSoon(ctx);
}

Xaml::FrameworkElement FindClass(const Xaml::DependencyObject& node, std::wstring_view ending, int depth = 0) {
    if (!node || depth > 60) return nullptr;
    winrt::hstring clsName = winrt::get_class_name(node);
    std::wstring_view cls = clsName;
    if (cls.ends_with(ending)) return node.try_as<Xaml::FrameworkElement>();
    if (cls.ends_with(L"LyricsHostView") || cls.ends_with(L"WebView2")) return nullptr;
    int children = Xaml::Media::VisualTreeHelper::GetChildrenCount(node);
    for (int i = 0; i < children; ++i)
        if (auto found = FindClass(Xaml::Media::VisualTreeHelper::GetChild(node, i), ending, depth + 1)) return found;
    return nullptr;
}

void UnhookSide(Side& side) {
    try {
        if (auto button = side.button.get()) {
            if (side.enabledToken.value) button.IsEnabledChanged(side.enabledToken);
            if (side.clickToken.value) button.Click(side.clickToken);
        }
        if (auto panes = side.panes.get(); panes && side.paneToken.value) panes.CurrentStateChanging(side.paneToken);
    } catch (...) {
    }
    side.enabledToken = side.clickToken = side.paneToken = {};
    side.player = nullptr;
    side.button = nullptr;
    side.panes = nullptr;
    side.ours = side.open = side.wasOpen = false;
}

// Finds Apple's player, its Lyrics button and its layouts. False when any is missing (an
// Apple Music update could rename them): then the layout is left to Apple.
bool HookSide(WindowCtx& ctx) {
    auto& side = ctx.side;
    if (auto button = side.button.get(); button && button.XamlRoot() && side.player.get() && side.panes.get()) return true;
    UnhookSide(side);
    auto player = FindClass(ctx.window.Content(), L".FullScreenPlayerView").try_as<Xaml::Controls::Control>();
    if (!player) return false;
    // The only on/off button in this view; it has no name, and its label is translated.
    auto button = FindClass(player, L".ToggleButton").try_as<Xaml::Controls::Primitives::ToggleButton>();
    auto grid = FindNamed(player, L"MainGrid");
    if (!button || !grid) return false;
    Xaml::VisualStateGroup panes{nullptr};
    for (auto group : Xaml::VisualStateManager::GetVisualStateGroups(grid))
        for (auto state : group.States())
            if (state.Name() == kSideOpen) panes = group;
    if (!panes) return false;
    side.player = winrt::make_weak(player);
    side.button = winrt::make_weak(button);
    side.panes = winrt::make_weak(panes);
    auto soon = [weak = ctx.weak_from_this()](auto&&...) {
        if (!g_stopping) FollowSideSoon(weak.lock());
    };
    side.enabledToken = button.IsEnabledChanged(soon);
    side.clickToken = button.Click(soon);
    auto now = panes.CurrentState();
    side.open = now && now.Name() == kSideOpen;
    side.movedAt = NowMs();
    // "Changing" comes as a slide starts. CurrentState still names the old layout until the
    // slide ends, so the new one is noted here, and ours can take over before Apple's is seen.
    side.paneToken = panes.CurrentStateChanging([weak = ctx.weak_from_this()](auto&&, Xaml::VisualStateChangedEventArgs const& args) {
        auto ctx = g_stopping ? nullptr : weak.lock();
        if (!ctx) return;
        auto next = args.NewState();
        ctx->side.open = next && next.Name() == kSideOpen;
        ctx->side.movedAt = NowMs();
        FollowSideSoon(ctx);
    });
    return true;
}

void SetSide(Side& side, bool open) {
    if (side.open != open)
        if (auto player = side.player.get())
            Xaml::VisualStateManager::GoToState(player, open ? kSideOpen : kSideShut, true);
    side.wasOpen = open;
}

// Which of Apple's own notices ("unavailable", "loading", "play a song") is up, if any.
enum class AppleLyrics { Has, None, Waiting };
AppleLyrics AppleState(const WindowCtx& ctx) {
    auto shown = [&](const wchar_t* name) {
        for (auto& slot : ctx.slots)
            if (auto view = slot.lyricsView.get())
                if (auto text = FindNamed(view, name); text && text.Visibility() == Xaml::Visibility::Visible) return true;
        return false;
    };
    if (shown(L"NotAvailableTextBlock")) return AppleLyrics::None;
    if (shown(L"LoadingTextBlock") || shown(L"UnloadedTextBlock")) return AppleLyrics::Waiting;
    return AppleLyrics::Has;
}

// Runs every round, and right after Apple or the page changes something. Acts only while
// Apple has no lyrics for the song. The button stays pressed in (IsChecked) through such
// songs, so it still says whether the user wants the lyrics side.
void FollowSide(WindowCtx& ctx) {
    if (ctx.name != L"FullScreenPlayerWindow" || ctx.slots.empty() || !HookSide(ctx)) return;
    auto& side = ctx.side;
    auto button = side.button.get();
    // Well after any slide, Windows' own answer is right: use it, in case a slide was already
    // under way when we hooked in.
    if (auto panes = side.panes.get(); panes && NowMs() - side.movedAt > 1000) {
        auto now = panes.CurrentState();
        side.open = now && now.Name() == kSideOpen;
    }
    auto apple = AppleState(ctx);
    if (button.IsEnabled() && (!side.ours || apple == AppleLyrics::Has)) {
        side.ours = false;  // Apple's lyrics, Apple's layout
        side.wasOpen = side.open;
        return;
    }
    std::wstring status;
    if (auto view = ctx.slots.front().view.get())
        status = winrt::unbox_value_or<winrt::hstring>(view.Tag(), L"");
    auto checked = button.IsChecked();
    bool wanted = checked && checked.Value();
    // "none" and "error" have a notice to show (no lyrics, or could not get them), so the side
    // opens for those too. Only "idle" (no song) or a silent page leaves it shut.
    if (status == L"ready" || status == L"none" || status == L"error") {
        if (!button.IsEnabled()) {
            button.IsEnabled(true);
            side.ours = true;
            Log(std::wstring(L"full screen: Apple has no lyrics for this song, showing ") + std::wstring(status == L"ready" ? L"ours" : L"our notice"));
        }
        SetSide(side, wanted);
    } else if (status == L"loading") {
        // Between songs: keep the side as it was, so it does not shut and open again.
        SetSide(side, wanted && side.wasOpen);
    } else {
        if (side.ours && apple == AppleLyrics::None) {
            button.IsEnabled(false);
            side.ours = false;
        }
        SetSide(side, false);
    }
}

// Leaves the layout the way Apple would have it.
void RestoreSide(WindowCtx& ctx) {
    auto& side = ctx.side;
    try {
        auto button = side.button.get();
        if (button && button.XamlRoot() && side.ours && AppleState(ctx) == AppleLyrics::None) {
            button.IsEnabled(false);
            SetSide(side, false);
        }
    } catch (...) {
    }
    UnhookSide(side);
}

// Clips the cover to rounded corners and bends its outline to match. The radius grows with
// the cover: 20 px on the 800 px cover of a 1440p screen.
void ShapeCover(const Xaml::FrameworkElement& art, const Xaml::Controls::Border& outline) {
    float width = static_cast<float>(art.ActualWidth()), height = static_cast<float>(art.ActualHeight());
    if (width < 1 || height < 1) return;
    float radius = std::max(8.0f, std::min(width, height) * 0.025f);
    auto visual = Xaml::Hosting::ElementCompositionPreview::GetElementVisual(art);
    winrt::Windows::Foundation::Numerics::float2 corner{radius, radius};
    visual.Clip(visual.Compositor().CreateRectangleClip(0, 0, width, height, corner, corner, corner, corner));
    if (outline) outline.CornerRadius({radius, radius, radius, radius});
}

// Gives the cover Apple's own corners back.
void RestoreCover(RoundArt& cover) {
    try {
        if (auto art = cover.art.get()) {
            if (cover.sizeToken.value) art.SizeChanged(cover.sizeToken);
            Xaml::Hosting::ElementCompositionPreview::GetElementVisual(art).Clip(nullptr);
        }
        if (auto outline = cover.outline.get()) outline.CornerRadius(cover.outlineWas);
    } catch (...) {
    }
    cover.sizeToken = {};
    cover.art = nullptr;
    cover.outline = nullptr;
}

// Never throws: a cover that cannot be rounded must not cost the lyrics.
void RoundCover(WindowCtx& ctx) {
    auto& cover = ctx.cover;
    if (ctx.name != L"FullScreenPlayerWindow" || cover.gaveUp) return;
    try {
        if (auto art = cover.art.get(); art && art.XamlRoot()) return;
        RestoreCover(cover);
        auto content = ctx.window.Content();
        auto art = content ? FindNamed(content, L"ActualArtwork") : nullptr;
        if (!art || art.ActualWidth() < 1 || Xaml::Media::VisualTreeHelper::GetChildrenCount(art) == 0) return;
        // ArtworkImage > AspectRatioGrid > Image, Border
        Xaml::Controls::Border outline{nullptr};
        auto grid = Xaml::Media::VisualTreeHelper::GetChild(art, 0);
        int children = Xaml::Media::VisualTreeHelper::GetChildrenCount(grid);
        for (int i = 0; i < children && !outline; ++i)
            outline = Xaml::Media::VisualTreeHelper::GetChild(grid, i).try_as<Xaml::Controls::Border>();
        cover.art = winrt::make_weak(art);
        if (outline) {
            cover.outlineWas = outline.CornerRadius();
            cover.outline = winrt::make_weak(outline);
        }
        ShapeCover(art, outline);
        cover.sizeToken = art.SizeChanged([weakArt = winrt::make_weak(art), weakLine = cover.outline](auto&&, auto&&) {
            try {
                if (auto element = weakArt.get()) ShapeCover(element, weakLine.get());
            } catch (...) {
            }
        });
        Log(ctx.name + L": cover corners rounded (outline was " + std::to_wstring(cover.outlineWas.TopLeft).substr(0, 4) + L")");
    } catch (...) {
        RestoreCover(cover);
        cover.gaveUp = true;
        Log(ctx.name + L": could not round the cover, leaving it as it is");
    }
}

// Takes everything of ours out of the window: web views closed, line notices unsubscribed,
// Apple's lyrics shown again. Safe to run more than once.
void Detach(WindowCtx& ctx) {
    RestoreSide(ctx);
    RestoreCover(ctx.cover);
    for (auto& slot : ctx.slots) Release(slot);
    bool had = !ctx.slots.empty() || ctx.spare;
    ctx.slots.clear();
    if (ctx.spare) {
        CloseView(ctx.spare, ctx.sparePage);
        ctx.spare = nullptr;
        ctx.sparePage = nullptr;
    }
    ctx.lastFound = 0;
    if (had) Log(ctx.name + L": Apple's lyrics restored");
}

std::atomic<double> g_lastSlowLog{-1e9};

// One attach round on the window's UI thread. Never throws.
void Round(WindowCtx& ctx) {
    if (ctx.retired) return;
    if (ctx.skipRounds > 0) {
        --ctx.skipRounds;
        return;
    }
    double start = NowMs();
    try {
        Attach(ctx);
        FollowSide(ctx);
        RoundCover(ctx);
        ctx.failures = 0;
    } catch (...) {
        std::wstring why = L"unknown";
        try {
            throw;
        } catch (const winrt::hresult_error& error) {
            why = Hex(error.code());
        } catch (...) {
        }
        // Undo everything here now, while this code is surely loaded, then back off:
        // 1, 2, 4 ... 64 rounds (half a second each) before trying this window again.
        try {
            Detach(ctx);
        } catch (...) {
        }
        ctx.failures = std::min(ctx.failures + 1, 7);
        ctx.skipRounds = 1 << (ctx.failures - 1);
        Log(ctx.name + L": attach failed " + why + L", retrying in " +
            std::to_wstring(ctx.skipRounds / 2.0).substr(0, 4) + L" s");
    }
    // This runs on Apple's UI thread: say so if a round costs more than a frame.
    double took = NowMs() - start;
    if (took > 16 && start - g_lastSlowLog > 60000) {
        g_lastSlowLog = start;
        wchar_t text[96];
        swprintf(text, 96, L": slow round, %.1f ms", took);
        Log(ctx.name + text);
    }
}

// ---- crash recorder ----------------------------------------------------------------
// Writes every serious exception in Apple Music to the log with the modules on the stack,
// so a crash shows whether it came from this DLL, the web view, WinUI or Apple's own code.
// Uses only stack buffers and WriteFile: no heap, no locks.

PVOID g_handler = nullptr;
// Counted apart, so the many harmless ones Windows handles itself (a busy printer service, a
// restarted helper) can never use up the room for a real crash.
std::atomic<int> g_crashes{0};
std::atomic<int> g_exceptions{0};
thread_local bool t_inHandler = false;

// Writes "module+0xoffset" (or the raw address) at out. Returns the characters written, or
// -1 for ntdll and KERNELBASE frames, which are left out of stacks.
int Where(void* address, wchar_t* out, int room, bool skipSystem = true) {
    HMODULE module = nullptr;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            static_cast<LPCWSTR>(address), &module) ||
        !module)
        return std::max(swprintf(out, room, L"%p", address), 0);
    wchar_t path[MAX_PATH];
    DWORD length = GetModuleFileNameW(module, path, MAX_PATH);
    if (!length) return std::max(swprintf(out, room, L"%p", address), 0);
    const wchar_t* name = wcsrchr(path, L'\\');
    name = name ? name + 1 : path;
    if (skipSystem && (_wcsnicmp(name, L"ntdll", 5) == 0 || _wcsnicmp(name, L"KERNELBASE", 10) == 0)) return -1;
    return std::max(swprintf(out, room, L"%ls+0x%llx", name,
                             static_cast<unsigned long long>(static_cast<char*>(address) -
                                                             reinterpret_cast<char*>(module))),
                    0);
}

LONG CALLBACK OnException(EXCEPTION_POINTERS* info) {
    const DWORD code = info->ExceptionRecord->ExceptionCode;
    // Debugger chatter, thread names and C++ throws (Apple's, and our own): not errors.
    if (code == 0x406D1388 || code == 0x40010006 || code == 0x4001000A || code == 0x80000003 ||
        code == 0x80000004 || code == 0xE06D7363 || code == 0x20474343)
        return EXCEPTION_CONTINUE_SEARCH;
    // Stack overflow and heap corruption: the stack or heap this handler needs is the broken part.
    if (code == 0xC00000FD || code == 0xC0000374) return EXCEPTION_CONTINUE_SEARCH;
    if (t_inHandler) return EXCEPTION_CONTINUE_SEARCH;
    const bool crash = (code & 0xF0000000) == 0xC0000000;
    if (crash ? g_crashes.fetch_add(1) >= 200 : g_exceptions.fetch_add(1) >= 60) return EXCEPTION_CONTINUE_SEARCH;
    t_inHandler = true;
    constexpr int kRoom = 1000;  // leaves space for the line ending
    wchar_t line[kRoom + 4];
    int used = 0;
    auto add = [&](int count) {
        if (count > 0) used = std::min(used + count, kRoom - 1);
    };
    SYSTEMTIME now;
    GetLocalTime(&now);
    add(swprintf(line, kRoom, L"%02d:%02d:%02d.%03d EXCEPTION 0x%08lx tid %lu at ", now.wHour, now.wMinute,
                 now.wSecond, now.wMilliseconds, code, GetCurrentThreadId()));
    add(Where(info->ExceptionRecord->ExceptionAddress, line + used, kRoom - used, false));
    if (code == 0xC000027B && info->ExceptionRecord->NumberParameters >= 2) {
        // Stowed WinRT errors: an array of pointers to records whose HRESULT sits at +8.
        auto list = reinterpret_cast<void**>(info->ExceptionRecord->ExceptionInformation[0]);
        auto count = info->ExceptionRecord->ExceptionInformation[1];
        for (ULONG_PTR i = 0; list && i < count && i < 4; ++i) {
            if (!list[i]) continue;
            add(swprintf(line + used, kRoom - used, L" stowed 0x%08x",
                         *reinterpret_cast<uint32_t*>(static_cast<char*>(list[i]) + 8)));
        }
    }
    void* frames[24];
    USHORT taken = CaptureStackBackTrace(1, 24, frames, nullptr);
    add(swprintf(line + used, kRoom - used, L" | stack:"));
    int shown = 0;
    for (USHORT i = 0; i < taken && shown < 12 && used < kRoom - 80; ++i) {
        wchar_t where[MAX_PATH + 32];
        int length = Where(frames[i], where, MAX_PATH + 32);
        if (length < 0) continue;
        add(swprintf(line + used, kRoom - used, L" %ls", where));
        ++shown;
    }
    line[used++] = L'\r';
    line[used++] = L'\n';
    WriteLogLine(line, used);
    t_inHandler = false;
    return EXCEPTION_CONTINUE_SEARCH;
}

// ---- what the page needs from Apple Music ----------------------------------------------
// Everything here runs on the worker thread. The page's clock works on these readings the
// way the Remote host's Smtc.cs does (the page's standalone.js is a port of it).

// Sends one message to every page we have placed, on each window's own UI thread.
void PostToAll(const std::wstring& json) {
    std::vector<std::shared_ptr<WindowCtx>> windows;
    {
        std::lock_guard lock(g_windowsLock);
        for (auto& ctx : g_windows)
            if (!ctx->retired) windows.push_back(ctx);
    }
    for (auto& ctx : windows)
        RunOnUi(ctx->queue, [ctx, json] {
            for (auto& slot : ctx->slots) PostTo(slot.view.get(), json);
        });
}

std::wstring Lower(std::wstring text) {
    for (auto& c : text) c = static_cast<wchar_t>(towlower(c));
    return text;
}

std::wstring BaseName(const std::wstring& path) {
    auto at = path.find_last_of(L"\\/");
    return at == std::wstring::npos ? path : path.substr(at + 1);
}

std::wstring Parent(const std::wstring& path) {
    auto at = path.find_last_of(L"\\/");
    return at == std::wstring::npos ? std::wstring{} : path.substr(0, at);
}

std::wstring ProcessName(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return {};
    wchar_t path[MAX_PATH];
    DWORD length = MAX_PATH;
    std::wstring name;
    if (QueryFullProcessImageNameW(process, 0, path, &length)) name = Lower(BaseName(std::wstring(path, length)));
    CloseHandle(process);
    return name;
}

// Reads a whole file as UTF-8 text, sharing it with a writer. Empty on failure.
std::wstring ReadText(const std::wstring& path, size_t cap = 4 * 1024 * 1024) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                              OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return {};
    std::string bytes;
    char chunk[16384];
    DWORD read = 0;
    while (ReadFile(file, chunk, sizeof chunk, &read, nullptr) && read > 0 && bytes.size() < cap) bytes.append(chunk, read);
    CloseHandle(file);
    if (bytes.size() >= cap) return {};
    if (bytes.starts_with("\xEF\xBB\xBF")) bytes.erase(0, 3);
    int length = MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), nullptr, 0);
    if (length <= 0) return {};
    std::wstring text(length, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), text.data(), length);
    return text;
}

// "Apple Music Labs" (a separate, private project) can play Apple Music faster or slower from
// a DLL in its AMPLibraryAgent helper. Windows still reports normal speed, so the speed Labs
// saved is read here. Off unless labs-speed.flag exists in the AMLyrics folder: nobody else
// needs the process scan. Without it the rate stays as Windows reports it.
struct LabsRate {
    std::wstring modePath;
    HANDLE owner = nullptr;  // the helper process Labs was found in; while it lives, so does the answer
    double nextScan = 0;
    FILETIME written{};
    ULONGLONG size = 0;
    double rate = -1;

    void Forget() {
        if (owner) CloseHandle(owner);
        owner = nullptr;
        modePath.clear();
        rate = -1;
        written = {};
        size = 0;
    }

    void Scan() {
        HANDLE processes = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (processes == INVALID_HANDLE_VALUE) return;
        PROCESSENTRY32W entry{sizeof entry};
        for (BOOL more = Process32FirstW(processes, &entry); more && modePath.empty(); more = Process32NextW(processes, &entry)) {
            if (_wcsicmp(entry.szExeFile, L"AMPLibraryAgent.exe") != 0) continue;
            HANDLE modules = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE, entry.th32ProcessID);
            if (modules == INVALID_HANDLE_VALUE) continue;
            MODULEENTRY32W module{sizeof module};
            for (BOOL next = Module32FirstW(modules, &module); next; next = Module32NextW(modules, &module)) {
                std::wstring name = Lower(module.szModule);
                if (!name.starts_with(L"applemusiclabschainprobe") || !name.ends_with(L".dll")) continue;
                std::wstring root = Parent(Parent(module.szExePath));
                if (root.empty()) continue;
                modePath = root + L"\\assets\\modes\\mode.txt";
                owner = OpenProcess(SYNCHRONIZE, FALSE, entry.th32ProcessID);
                if (!owner) {
                    modePath.clear();  // cannot tell when it closes: look again on the next scan
                    break;
                }
                Log(L"Apple Music Labs found: speed from " + modePath);
                break;
            }
            CloseHandle(modules);
        }
        CloseHandle(processes);
    }

    static double Parse(std::wstring text) {
        text = Lower(text);
        while (!text.empty() && iswspace(text.back())) text.pop_back();
        while (!text.empty() && iswspace(text.front())) text.erase(0, 1);
        // Labs saves its mode by name: nightcore plays 1.25x, daycore (or "slow") 0.85x.
        if (text.find(L"night") != std::wstring::npos) return 1.25;
        if (text.find(L"day") != std::wstring::npos || text.find(L"slow") != std::wstring::npos) return 0.85;
        wchar_t* end = nullptr;
        double value = wcstod(text.c_str(), &end);
        bool whole = end && end != text.c_str() && *end == 0;
        return whole && value >= 0.5 && value <= 1.3 ? std::round(value * 1e6) / 1e6 : 1;
    }

    double Read(double reported) {
        double now = NowMs();
        if (owner && WaitForSingleObject(owner, 0) == WAIT_OBJECT_0) Forget();
        if (modePath.empty() && now >= nextScan) {
            nextScan = now + 10000;
            if (GetFileAttributesW((std::wstring(kFolder) + L"\\labs-speed.flag").c_str()) != INVALID_FILE_ATTRIBUTES) Scan();
        }
        if (modePath.empty()) return reported;
        WIN32_FILE_ATTRIBUTE_DATA data{};
        if (!GetFileAttributesExW(modePath.c_str(), GetFileExInfoStandard, &data)) return rate > 0 ? rate : reported;
        ULONGLONG length = (static_cast<ULONGLONG>(data.nFileSizeHigh) << 32) | data.nFileSizeLow;
        if (rate > 0 && length == size && CompareFileTime(&data.ftLastWriteTime, &written) == 0) return rate;
        std::wstring text = ReadText(modePath, 4096);
        auto line = text.substr(0, text.find_first_of(L"\r\n"));
        // Labs empties the file and then writes it: keep the last speed meanwhile.
        if (line.find_first_not_of(L" \t") == std::wstring::npos) return rate > 0 ? rate : reported;
        written = data.ftLastWriteTime;
        size = length;
        rate = Parse(line);
        return rate;
    }
};

// How loud Apple Music is right now. It plays through its helper AMPLibraryAgent, which has
// several audio sessions (most idle), so this takes the loudest of all of them on every
// output. -1 when there is no session at all ("cannot hear it", not "silent").
struct AppleSound {
    winrt::com_ptr<IMMDeviceEnumerator> devices;
    std::vector<winrt::com_ptr<IAudioMeterInformation>> meters;
    double refreshedAt = -1e9;

    void Refresh() {
        meters.clear();
        refreshedAt = NowMs();
        if (!devices &&
            FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), devices.put_void())))
            return;
        winrt::com_ptr<IMMDeviceCollection> outputs;
        if (FAILED(devices->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, outputs.put()))) return;
        UINT count = 0;
        outputs->GetCount(&count);
        for (UINT i = 0; i < count; ++i) {
            winrt::com_ptr<IMMDevice> device;
            winrt::com_ptr<IAudioSessionManager2> manager;
            winrt::com_ptr<IAudioSessionEnumerator> sessions;
            if (FAILED(outputs->Item(i, device.put())) ||
                FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, manager.put_void())) ||
                FAILED(manager->GetSessionEnumerator(sessions.put())))
                continue;
            int sessionCount = 0;
            sessions->GetCount(&sessionCount);
            for (int s = 0; s < sessionCount; ++s) {
                winrt::com_ptr<IAudioSessionControl> control;
                if (FAILED(sessions->GetSession(s, control.put()))) continue;
                auto control2 = control.try_as<IAudioSessionControl2>();
                DWORD pid = 0;
                if (!control2 || FAILED(control2->GetProcessId(&pid)) || !pid) continue;
                auto name = ProcessName(pid);
                if (name != L"amplibraryagent.exe" && name != L"applemusic.exe") continue;
                if (auto meter = control.try_as<IAudioMeterInformation>()) meters.push_back(meter);
            }
        }
    }

    double Peak() {
        double since = NowMs() - refreshedAt;
        if (since > 5000 || (meters.empty() && since > 1000)) Refresh();
        if (meters.empty()) return -1;
        double loudest = Loudest();
        // Apple Music can open a new session for a jump or a new song. The ones known so far
        // then stay silent, so while it is quiet, look for new ones often.
        if (loudest <= 0 && NowMs() - refreshedAt > 150) {
            Refresh();
            if (meters.empty()) return -1;
            loudest = Loudest();
        }
        return loudest;
    }

    double Loudest() {
        float loudest = 0;
        for (auto& meter : meters) {
            float value = 0;
            if (SUCCEEDED(meter->GetPeakValue(&value))) loudest = std::max(loudest, value);
            else refreshedAt = -1e9;  // a session went away: look again next time
        }
        return loudest;
    }
};

// Windows' media session for Apple Music, read from inside Apple Music. Title, artist and
// album are re-read only when Windows says they changed (and every 5 s to be safe); position
// and play state every 100 ms. A reading that differs from the last is posted to the pages.
struct MediaReader {
    MediaControl::GlobalSystemMediaTransportControlsSessionManager manager{nullptr};
    MediaControl::GlobalSystemMediaTransportControlsSession session{nullptr};
    winrt::event_token sessionsToken{};
    winrt::event_token propsToken{};
    // Shared with the callbacks: one can still be running after it is unsubscribed.
    struct Signals {
        std::atomic<bool> rehook{true};
        std::atomic<bool> propsDirty{true};
    };
    std::shared_ptr<Signals> signals = std::make_shared<Signals>();
    int emptyReads = 0;
    double propsAt = -1e9;
    std::wstring title, artist, album;
    std::wstring last;
    LabsRate labs;
    double failedAt = -1e9;

    void Unhook() {
        try {
            if (session && propsToken.value) session.MediaPropertiesChanged(propsToken);
        } catch (...) {
        }
        propsToken = {};
        session = nullptr;
    }

    // Lets go of everything Windows gave us; the next reading asks for it afresh.
    void Reset() {
        Unhook();
        try {
            if (manager && sessionsToken.value) manager.SessionsChanged(sessionsToken);
        } catch (...) {
        }
        sessionsToken = {};
        manager = nullptr;
        signals->rehook = true;
        emptyReads = 0;
    }

    void Close() {
        Reset();
        labs.Forget();
    }

    // Windows can answer with nothing (no error, just no object) while a session is opening or
    // closing. Reading from that crashed Apple Music twice on 2026-12-20.
    void Empty() {
        if (++emptyReads < 20) return;  // 2 s of nothing: start over
        Log(L"media session gives no readings, starting over");
        Reset();
    }

    static const wchar_t* StatusName(MediaControl::GlobalSystemMediaTransportControlsSessionPlaybackStatus status) {
        using S = MediaControl::GlobalSystemMediaTransportControlsSessionPlaybackStatus;
        switch (status) {
            case S::Playing: return L"Playing";
            case S::Paused: return L"Paused";
            case S::Stopped: return L"Stopped";
            case S::Opened: return L"Opened";
            case S::Changing: return L"Changing";
            default: return L"Closed";
        }
    }

    void Poll() {
        double now = NowMs();
        if (now - failedAt < 2000) return;
        std::wstring json;
        try {
            if (!manager) {
                manager = MediaControl::GlobalSystemMediaTransportControlsSessionManager::RequestAsync().get();
                if (!manager) {
                    failedAt = now;
                    return;
                }
                sessionsToken = manager.SessionsChanged([signals = signals](auto&&, auto&&) {
                    signals->rehook = true;
                    signals->propsDirty = true;
                });
            }
            if (signals->rehook.exchange(false)) {
                Unhook();
                for (auto candidate : manager.GetSessions()) {
                    if (!candidate || std::wstring_view(candidate.SourceAppUserModelId()).find(L"AppleMusic") == std::wstring_view::npos) continue;
                    session = candidate;
                    propsToken = session.MediaPropertiesChanged([signals = signals](auto&&, auto&&) { signals->propsDirty = true; });
                    break;
                }
                signals->propsDirty = true;
            }
            if (!session) {
                json = L"{\"type\":\"media\",\"ok\":false}";
            } else {
                // The title first, then the clock: a new title must not be paired with an older position.
                if (signals->propsDirty.exchange(false) || now - propsAt >= 5000) {
                    propsAt = now;
                    auto props = session.TryGetMediaPropertiesAsync().get();
                    if (!props) {
                        signals->propsDirty = true;
                        return Empty();
                    }
                    title = props.Title();
                    artist = props.Artist();
                    album = props.AlbumTitle();
                }
                auto playback = session.GetPlaybackInfo();
                auto timeline = session.GetTimelineProperties();
                if (!playback || !timeline) return Empty();
                emptyReads = 0;
                auto reportedRate = playback.PlaybackRate();
                double rate = labs.Read(reportedRate ? reportedRate.Value() : 1.0);
                auto stamp = timeline.LastUpdatedTime().time_since_epoch().count();
                double stampMs = stamp ? (static_cast<double>(stamp) - 116444736000000000.0) / 10000.0 : 0;
                json = L"{\"type\":\"media\",\"ok\":true,\"hasProps\":true,\"title\":" + JsonString(title) +
                       L",\"artist\":" + JsonString(artist) + L",\"album\":" + JsonString(album) + L",\"status\":\"" +
                       StatusName(playback.PlaybackStatus()) + L"\",\"posTicks\":" +
                       Num(static_cast<double>(timeline.Position().count())) + L",\"stampMs\":" + Num(stampMs) +
                       L",\"durTicks\":" + Num(static_cast<double>((timeline.EndTime() - timeline.StartTime()).count())) +
                       L",\"rate\":" + Num(rate) + L"}";
            }
        } catch (const winrt::hresult_error& error) {
            failedAt = now;
            Reset();
            Log(L"media session read failed " + Hex(error.code()));
            return;
        }
        if (json == last) return;
        last = json;
        {
            std::lock_guard lock(g_mediaLock);
            g_mediaJson = json;
        }
        PostToAll(json);
    }
};

// Apple Music's own saved lyric files. While its lyrics view is open, Apple Music downloads
// each song's lyrics and Windows keeps them in the app's web cache. Each file names its song
// by Apple's catalogue number; the page asks the store which song that is.
struct AppleFiles {
    struct Entry {
        double written = 0;  // ms since 1970
        std::wstring id;
        double length = 0;   // seconds, from the lyrics' own <body dur="...">
    };
    std::wstring root;                          // ...\AC\INetCache
    std::map<std::wstring, Entry> files;        // by path
    std::map<std::wstring, FILETIME> stamps;    // by path: read again only when changed
    HANDLE change = INVALID_HANDLE_VALUE;
    double changedAt = -1;                      // a change is waiting to be looked at
    double listedAt = -1e9;
    double searchedAt = -1e9;

    void Close() {
        if (change != INVALID_HANDLE_VALUE) FindCloseChangeNotification(change);
        change = INVALID_HANDLE_VALUE;
    }

    bool FindRoot() {
        if (!root.empty()) return true;
        double now = NowMs();
        if (now - searchedAt < 30000) return false;
        searchedAt = now;
        std::wstring packages = LocalAppData() + L"\\Packages\\";
        WIN32_FIND_DATAW found;
        HANDLE search = FindFirstFileW((packages + L"AppleInc.AppleMusicWin_*").c_str(), &found);
        if (search == INVALID_HANDLE_VALUE) return false;
        do {
            std::wstring cache = packages + found.cFileName + L"\\AC\\INetCache";
            if (GetFileAttributesW(cache.c_str()) != INVALID_FILE_ATTRIBUTES) {
                root = cache;
                break;
            }
        } while (FindNextFileW(search, &found));
        FindClose(search);
        if (root.empty()) return false;
        change = FindFirstChangeNotificationW(root.c_str(), TRUE,
                                              FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_SIZE);
        if (change == INVALID_HANDLE_VALUE) root.clear();  // try again in 30 s
        return !root.empty();
    }

    static double ParseTime(std::wstring text) {
        while (!text.empty() && (text.back() == L's' || iswspace(text.back()))) text.pop_back();
        double total = 0;
        size_t start = 0;
        while (start <= text.size()) {
            size_t colon = text.find(L':', start);
            std::wstring part = text.substr(start, colon == std::wstring::npos ? std::wstring::npos : colon - start);
            wchar_t* end = nullptr;
            double value = wcstod(part.c_str(), &end);
            if (part.empty() || !end || *end) return 0;
            total = total * 60 + value;
            if (colon == std::wstring::npos) break;
            start = colon + 1;
        }
        return total;
    }

    static std::optional<Entry> Describe(const std::wstring& path) {
        std::wstring text = ReadText(path);
        Json::JsonObject doc{nullptr};
        if (text.empty() || !Json::JsonObject::TryParse(text, doc)) return std::nullopt;
        try {
            auto data = doc.GetNamedArray(L"data", nullptr);
            if (!data || data.Size() == 0) return std::nullopt;
            auto first = data.GetObjectAt(0);
            Entry entry;
            entry.id = first.GetNamedString(L"id", L"");
            if (entry.id.empty()) return std::nullopt;
            auto attributes = first.GetNamedObject(L"attributes", nullptr);
            std::wstring ttml = attributes ? std::wstring(attributes.GetNamedString(L"ttmlLocalizations", L"")) : L"";
            if (ttml.empty() && attributes) ttml = attributes.GetNamedString(L"ttml", L"");
            auto body = ttml.find(L"<body");
            auto close = body == std::wstring::npos ? body : ttml.find(L'>', body);
            auto dur = body == std::wstring::npos ? body : ttml.find(L" dur=\"", body);
            if (dur != std::wstring::npos && dur < close) {
                auto end = ttml.find(L'"', dur + 6);
                if (end != std::wstring::npos) entry.length = ParseTime(ttml.substr(dur + 6, end - dur - 6));
            }
            return entry;
        } catch (const winrt::hresult_error&) {
            return std::nullopt;  // half written, or not lyrics
        }
    }

    void Walk(const std::wstring& folder, std::map<std::wstring, Entry>& out, std::map<std::wstring, FILETIME>& seen, int depth) {
        if (depth > 6) return;
        WIN32_FIND_DATAW found;
        HANDLE search = FindFirstFileExW((folder + L"\\*").c_str(), FindExInfoBasic, &found, FindExSearchNameMatch, nullptr,
                                         FIND_FIRST_EX_LARGE_FETCH);
        if (search == INVALID_HANDLE_VALUE) return;
        do {
            std::wstring name = found.cFileName;
            if (name == L"." || name == L"..") continue;
            std::wstring path = folder + L"\\" + name;
            if (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                if (!(found.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) Walk(path, out, seen, depth + 1);
                continue;
            }
            std::wstring lower = Lower(name);
            if (lower.find(L"lyrics") == std::wstring::npos || !lower.ends_with(L".json")) continue;
            ULONGLONG ticks = (static_cast<ULONGLONG>(found.ftLastWriteTime.dwHighDateTime) << 32) | found.ftLastWriteTime.dwLowDateTime;
            seen[path] = found.ftLastWriteTime;
            auto known = stamps.find(path);
            auto old = files.find(path);
            if (known != stamps.end() && CompareFileTime(&known->second, &found.ftLastWriteTime) == 0 && old != files.end()) {
                out[path] = old->second;
                continue;
            }
            if (known != stamps.end() && CompareFileTime(&known->second, &found.ftLastWriteTime) == 0) continue;  // unreadable, unchanged
            stamps[path] = found.ftLastWriteTime;
            if (auto entry = Describe(path)) {
                entry->written = (static_cast<double>(ticks) - 116444736000000000.0) / 10000.0;
                out[path] = *entry;
            }
        } while (FindNextFileW(search, &found));
        FindClose(search);
    }

    // Returns true when the set of lyric files changed.
    bool List() {
        if (!FindRoot()) return false;
        listedAt = NowMs();
        std::map<std::wstring, Entry> out;
        std::map<std::wstring, FILETIME> seen;
        Walk(root, out, seen, 0);
        std::erase_if(stamps, [&](const auto& pair) { return !seen.contains(pair.first); });
        bool changed = out.size() != files.size();
        for (auto it = out.begin(), old = files.begin(); !changed && it != out.end(); ++it, ++old)
            changed = it->first != old->first || it->second.written != old->second.written;
        files = std::move(out);
        return changed;
    }

    std::wstring ListJson() {
        // Newest first. Windows keeps many hundreds; a low limit here hid lyrics of songs last
        // opened weeks ago.
        std::vector<std::pair<const std::wstring*, const Entry*>> newest;
        for (auto& [path, entry] : files) newest.emplace_back(&path, &entry);
        std::sort(newest.begin(), newest.end(), [](auto& a, auto& b) { return a.second->written > b.second->written; });
        if (newest.size() > 5000) newest.resize(5000);
        std::wstring json = L"[";
        for (auto& [path, entry] : newest) {
            if (json.size() > 1) json += L",";
            json += L"{\"path\":" + JsonString(*path) + L",\"written\":" + Num(entry->written) + L",\"id\":" +
                    JsonString(entry->id) + L",\"length\":" + Num(entry->length) + L"}";
        }
        return json + L"]";
    }

    // Answers the pages' requests. A file is read only if it is one of the lyric files listed.
    void Serve() {
        std::deque<FileRequest> requests;
        {
            std::lock_guard lock(g_requestLock);
            requests.swap(g_requests);
        }
        for (auto& request : requests) {
            std::wstring json;
            if (request.list) {
                if (NowMs() - listedAt > 1000) List();
                json = L"{\"type\":\"appleFiles\",\"id\":" + Num(request.id) + L",\"files\":" + ListJson() + L"}";
            } else {
                std::wstring text = files.contains(request.path) ? ReadText(request.path) : L"";
                json = L"{\"type\":\"appleFile\",\"id\":" + Num(request.id) + L",\"json\":" +
                       (text.empty() ? std::wstring(L"null") : JsonString(text)) + L"}";
            }
            RunOnUi(request.queue, [weak = request.view, json] { PostTo(weak.get(), json); });
        }
    }

    // Apple Music just saved something in its web cache. Half a second later (one file comes
    // as several changes), list again and tell the pages if a lyric file is new.
    void Watch() {
        if (change == INVALID_HANDLE_VALUE) {
            FindRoot();
            return;
        }
        if (WaitForSingleObject(change, 0) == WAIT_OBJECT_0) {
            FindNextChangeNotification(change);
            if (changedAt < 0) changedAt = NowMs();
        }
        if (changedAt >= 0 && NowMs() - changedAt > 500) {
            changedAt = -1;
            if (List()) PostToAll(L"{\"type\":\"appleFilesChanged\"}");
        }
    }
};

// ---- worker ---------------------------------------------------------------------------

// Apple keeps its windows in the app-wide property store: MainWindow, FullScreenPlayerWindow
// (while the full-screen player is open), and others. Lookups there never throw at us.
std::vector<std::pair<std::wstring, Xaml::Window>> AppleWindows() {
    std::vector<std::pair<std::wstring, Xaml::Window>> out;
    auto properties = winrt::Windows::ApplicationModel::Core::CoreApplication::Properties();
    for (auto pair : properties) {
        auto window = pair.Value().try_as<Xaml::Window>();
        if (window) out.emplace_back(std::wstring(pair.Key()), window);
    }
    return out;
}

// Apple Music's saved lyric files, on a thread of their own: the first listing reads every
// lyric file in the cache, which must not hold up the media readings.
DWORD WINAPI FileWorker(void*) {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    {
        AppleFiles files;
        while (!g_stopping) {
            HANDLE waits[3] = {g_quit, g_fileWake, files.change};
            DWORD count = files.change == INVALID_HANDLE_VALUE ? 2 : 3;
            DWORD woke = WaitForMultipleObjects(count, waits, FALSE, files.changedAt >= 0 ? 100 : 1000);
            if (woke == WAIT_OBJECT_0) break;
            try {
                files.Serve();
                files.Watch();
            } catch (const winrt::hresult_error& error) {
                Log(L"lyric files error " + Hex(error.code()));
            } catch (...) {
                Log(L"lyric files error (unknown)");
            }
        }
        files.Close();
    }
    winrt::uninit_apartment();
    return 0;
}

DWORD WINAPI Worker(void*) {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    std::wstring flag = std::wstring(kFolder) + L"\\dump.flag";
    auto media = std::make_unique<MediaReader>();
    AppleSound sound;
    // Every 100 ms the media reading; every 15 ms while the page listens, the sound level;
    // every 500 ms the window and lyrics round.
    double nextMedia = 0, nextRound = 0;
    for (;;) {
        double now = NowMs();
        bool listening = now < g_listenUntil;
        double next = std::min(nextMedia, nextRound);
        if (listening) next = std::min(next, now + 15);
        HANDLE waits[2] = {g_quit, g_listenWake};
        DWORD woke = WaitForMultipleObjects(2, waits, FALSE, static_cast<DWORD>(std::clamp(next - now, 0.0, 100.0)));
        if (woke == WAIT_OBJECT_0) break;
        now = NowMs();
        if (now < g_listenUntil) {
            try {
                double peak = sound.Peak();
                PostToAll(L"{\"type\":\"peak\",\"v\":" + Num(peak) + L",\"at\":" + Num(EpochMs()) + L"}");
            } catch (...) {
            }
        }
        if (now >= nextMedia) {
            nextMedia = now + 100;
            try {
                media->Poll();
            } catch (...) {
                Log(L"media reading failed (unknown)");
            }
        }
        if (now < nextRound) continue;
        nextRound = now + 500;
        try {
            auto windows = AppleWindows();
            std::vector<std::shared_ptr<WindowCtx>> current, retiring;
            {
                std::lock_guard lock(g_windowsLock);
                // A window is forgotten only once everything of ours is out of it.
                std::erase_if(g_windows, [](const std::shared_ptr<WindowCtx>& ctx) { return ctx->detached.load(); });
                for (auto& ctx : g_windows) {
                    if (ctx->retired) continue;
                    bool listed = false;
                    for (auto& [name, window] : windows)
                        if (winrt::get_abi(window) == winrt::get_abi(ctx->window)) listed = true;
                    if (listed) continue;
                    ctx->retired = true;
                    retiring.push_back(ctx);
                    Log(ctx->name + L": window gone");
                }
                for (auto& [name, window] : windows) {
                    bool known = false;
                    for (auto& ctx : g_windows)
                        if (!ctx->retired && winrt::get_abi(window) == winrt::get_abi(ctx->window)) known = true;
                    if (known) continue;
                    auto ctx = std::make_shared<WindowCtx>();
                    ctx->name = name;
                    ctx->window = window;
                    ctx->queue = window.DispatcherQueue();
                    if (!ctx->queue) continue;
                    g_windows.push_back(ctx);
                    Log(name + L": window found");
                }
                for (auto& ctx : g_windows)
                    if (!ctx->retired) current.push_back(ctx);
            }
            for (auto& ctx : retiring) {
                bool queued = RunOnUi(ctx->queue, [ctx] {
                    try {
                        Detach(*ctx);
                    } catch (...) {
                        Log(ctx->name + L": restore failed");
                    }
                    ctx->detached = true;
                });
                // Its UI thread has ended, and its UI with it.
                if (!queued) ctx->detached = true;
            }
            // Skip a round while the last one is still queued; otherwise visit every window.
            if (g_rounds == 0) {
                for (auto& ctx : current) {
                    ++g_rounds;
                    if (!RunOnUi(ctx->queue, [ctx] {
                            Round(*ctx);
                            --g_rounds;
                        }))
                        --g_rounds;
                }
            }
            if (GetFileAttributesW(flag.c_str()) != INVALID_FILE_ATTRIBUTES) {
                DeleteFileW(flag.c_str());
                for (auto& ctx : current)
                    RunOnUi(ctx->queue, [ctx] { DumpTree(ctx->window, ctx->name); });
            }
        } catch (const winrt::hresult_error& error) {
            Log(L"worker error " + Hex(error.code()));
        } catch (...) {
            Log(L"worker error (unknown)");
        }
    }
    media->Close();
    media.reset();
    sound = {};
    winrt::uninit_apartment();
    return 0;
}

}  // namespace

extern "C" __declspec(dllexport) void AmlStart() {
    FillPaths();
    CreateDirectoryW(kFolder, nullptr);
    g_stopping = false;
    g_rounds = 0;
    g_warnedConfig = false;
    g_loggedReadable = false;
    g_quit = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    g_fileWake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    g_listenWake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    g_listenUntil = 0;
    {
        std::lock_guard lock(g_mediaLock);
        g_mediaJson.clear();
    }
    g_crashes = 0;
    g_exceptions = 0;
    g_handler = AddVectoredExceptionHandler(1, OnException);
    g_worker = CreateThread(nullptr, 0, Worker, nullptr, 0, nullptr);
    g_fileWorker = CreateThread(nullptr, 0, FileWorker, nullptr, 0, nullptr);
    Log(L"started");
}

// Stops everything and gives Apple's lyrics back. Always returns FALSE, which tells the
// loader to keep the old copy in memory (about 1 MB per update, until Apple Music closes).
// Windows gives no way to know that the last callback has left our code, and freeing code
// that is still running crashes Apple Music.
extern "C" __declspec(dllexport) BOOL AmlStop() {
    g_stopping = true;  // queued rounds, line notices and page messages now do nothing
    if (g_handler) RemoveVectoredExceptionHandler(g_handler);
    g_handler = nullptr;
    bool clean = true;
    if (g_quit) SetEvent(g_quit);
    for (HANDLE* thread : {&g_worker, &g_fileWorker}) {
        if (!*thread) continue;
        if (WaitForSingleObject(*thread, 5000) == WAIT_OBJECT_0) {
            CloseHandle(*thread);
            *thread = nullptr;
        } else {
            clean = false;
            Log(thread == &g_worker ? L"worker did not stop in time" : L"file worker did not stop in time");
        }
    }
    {
        std::lock_guard lock(g_requestLock);
        g_requests.clear();
    }
    // Put Apple's lyrics back, on each window's own UI thread, before this code goes away.
    // That includes windows that are gone but not yet tidied.
    std::vector<std::shared_ptr<WindowCtx>> windows;
    {
        std::lock_guard lock(g_windowsLock);
        windows.swap(g_windows);
    }
    for (auto& ctx : windows) {
        if (ctx->detached) continue;
        // Shared with the queued work, so a late finish never signals a closed handle.
        std::shared_ptr<void> done(CreateEventW(nullptr, TRUE, FALSE, nullptr), CloseHandle);
        if (!done.get()) {
            clean = false;
            continue;
        }
        ++g_queued;
        bool queued = ctx->queue.TryEnqueue([ctx, done] {
            try {
                Detach(*ctx);
            } catch (...) {
                Log(L"restore failed");
            }
            ctx->detached = true;
            --g_queued;
            SetEvent(done.get());
        });
        if (!queued) {
            --g_queued;  // its UI thread has ended
        } else if (WaitForSingleObject(done.get(), 3000) != WAIT_OBJECT_0) {
            clean = false;
            Log(ctx->name + L": restore did not finish in time");
        }
    }
    for (int i = 0; i < 300 && g_queued > 0; ++i) Sleep(10);
    clean = clean && g_queued == 0;
    if (clean) {
        for (HANDLE* event : {&g_quit, &g_fileWake, &g_listenWake}) {
            if (*event) CloseHandle(*event);
            *event = nullptr;
        }
    }
    Log(clean ? L"stopped" : L"stopped, but something did not finish in time");
    return FALSE;
}
