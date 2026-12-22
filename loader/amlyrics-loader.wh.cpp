// ==WindhawkMod==
// @id              amlyrics-loader
// @name            Apple Music lyrics swap (loader)
// @description     Better lyrics inside Apple Music for Windows: loads %PUBLIC%\AMLyrics\amlyrics.dll (installed by am-lyrics SETUP.bat) and reloads it when it changes
// @version         1.4
// @author          goofery2735
// @github          https://github.com/goofery2735
// @include         AppleMusic.exe
// @homepage        https://github.com/goofery2735/am-lyrics
// @license         MIT
// @compilerOptions -ladvapi32
// ==/WindhawkMod==

// The real work lives in amlyrics.dll, which is built outside Windhawk. This stub only
// copies it to a fresh file name (so the original never gets locked), loads the copy,
// and swaps in a new build when the file on disk changes. No restart of Apple Music.

#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

#include <cwchar>
#include <string>

namespace {

// %PUBLIC%\AMLyrics, which is C:\Users\Public\AMLyrics on most PCs. Set in Wh_ModInit.
wchar_t kFolder[MAX_PATH] = L"C:\\Users\\Public\\AMLyrics";
wchar_t kSource[MAX_PATH] = L"C:\\Users\\Public\\AMLyrics\\amlyrics.dll";

void FillPaths() {
    wchar_t pub[MAX_PATH - 40];
    DWORD length = GetEnvironmentVariableW(L"PUBLIC", pub, MAX_PATH - 40);
    if (!length || length >= MAX_PATH - 40) return;  // keep the usual place
    swprintf(kFolder, MAX_PATH, L"%ls\\AMLyrics", pub);
    swprintf(kSource, MAX_PATH, L"%ls\\amlyrics.dll", kFolder);
}

using StartFn = void(__cdecl*)();
using StopFn = BOOL(__cdecl*)();

HANDLE g_thread = nullptr;
HANDLE g_quit = nullptr;
HMODULE g_module = nullptr;

// The folder is in %PUBLIC%, which every account on the PC can see. Load only a mod that
// belongs to this account (or to administrators or Windows, which an ordinary account
// cannot change) and that nobody else may change, so nobody else on the PC can put their code
// into this Apple Music.
bool IsTrusted(PSID who, PSID me) {
    return IsWellKnownSid(who, WinBuiltinAdministratorsSid) || IsWellKnownSid(who, WinLocalSystemSid) || EqualSid(who, me);
}

// True when the permission list lets only trusted accounts write, delete or re-permission.
bool OnlyTrustedCanChange(PACL list, PSID me) {
    if (!list) return false;  // no list at all: everyone may do everything
    constexpr DWORD kChange = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA | FILE_DELETE_CHILD |
                              DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_WRITE | GENERIC_ALL;
    for (DWORD i = 0; i < list->AceCount; ++i) {
        void* entry = nullptr;
        if (!GetAce(list, i, &entry)) return false;
        auto header = static_cast<ACE_HEADER*>(entry);
        if (header->AceType == ACCESS_DENIED_ACE_TYPE || (header->AceFlags & INHERIT_ONLY_ACE)) continue;
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return false;  // a kind we do not read: not safe
        auto allowed = static_cast<ACCESS_ALLOWED_ACE*>(entry);
        if ((allowed->Mask & kChange) && !IsTrusted(&allowed->SidStart, me)) return false;
    }
    return true;
}

bool IsSafe(const wchar_t* path) {
    PSID owner = nullptr;
    PACL list = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (GetNamedSecurityInfoW(path, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, nullptr,
                              &list, nullptr, &descriptor) != ERROR_SUCCESS)
        return false;
    bool ok = false;
    HANDLE token = nullptr;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        alignas(TOKEN_USER) BYTE buffer[256];
        DWORD length = 0;
        if (GetTokenInformation(token, TokenUser, buffer, sizeof buffer, &length)) {
            PSID me = reinterpret_cast<TOKEN_USER*>(buffer)->User.Sid;
            ok = IsTrusted(owner, me) && OnlyTrustedCanChange(list, me);
        }
        CloseHandle(token);
    }
    LocalFree(descriptor);
    return ok;
}

bool ReadStamp(FILETIME& stamp, ULONGLONG& size) {
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(kSource, GetFileExInfoStandard, &data)) return false;
    stamp = data.ftLastWriteTime;
    size = (static_cast<ULONGLONG>(data.nFileSizeHigh) << 32) | data.nFileSizeLow;
    return size > 0;
}

void Unload() {
    if (!g_module) return;
    auto stop = reinterpret_cast<StopFn>(GetProcAddress(g_module, "AmlStop"));
    // AmlStop returns FALSE to keep the old copy in memory (a small leak until Apple Music
    // closes) rather than freeing code that a Windows callback may still be running.
    if (!stop || stop()) FreeLibrary(g_module);
    g_module = nullptr;
}

// Deletes earlier copies. Ones still loaded (here or in another Apple Music) are locked
// and simply stay until next time.
void CleanRunFolder() {
    std::wstring pattern = std::wstring(kFolder) + L"\\run\\amlyrics-*.dll";
    WIN32_FIND_DATAW found;
    HANDLE search = FindFirstFileW(pattern.c_str(), &found);
    if (search == INVALID_HANDLE_VALUE) return;
    do {
        DeleteFileW((std::wstring(kFolder) + L"\\run\\" + found.cFileName).c_str());
    } while (FindNextFileW(search, &found));
    FindClose(search);
}

// Returns false only when the copy failed (often a passing lock), so the watcher tries again.
// A build that cannot load at all (wrong owner, wrong kind of PC) waits for a new file.
bool LoadCurrent(unsigned generation) {
    std::wstring run = std::wstring(kFolder) + L"\\run";
    CreateDirectoryW(run.c_str(), nullptr);
    if (!IsSafe(kFolder) || !IsSafe(kSource) || !IsSafe(run.c_str())) {
        Wh_Log(L"not loading: another account owns or can change %s or the mod in it; run SETUP.bat", kFolder);
        return true;
    }
    CleanRunFolder();
    // The tick count keeps the name new even if the mod restarts while an old copy of the
    // same process and generation is still mapped.
    std::wstring copy = std::wstring(kFolder) + L"\\run\\amlyrics-" +
                        std::to_wstring(GetCurrentProcessId()) + L"-" +
                        std::to_wstring(generation) + L"-" + std::to_wstring(GetTickCount64()) + L".dll";
    if (!CopyFileW(kSource, copy.c_str(), FALSE)) {
        Wh_Log(L"copy failed: %u", GetLastError());
        return false;
    }
    g_module = LoadLibraryW(copy.c_str());
    if (!g_module) {
        Wh_Log(L"LoadLibrary failed: %u", GetLastError());
        DeleteFileW(copy.c_str());
        return true;
    }
    auto start = reinterpret_cast<StartFn>(GetProcAddress(g_module, "AmlStart"));
    if (start) start();
    Wh_Log(L"loaded %s", copy.c_str());
    return true;
}

DWORD WINAPI Watch(void*) {
    FILETIME loaded{};
    bool haveLoaded = false;
    FILETIME pending{};
    ULONGLONG pendingSize = 0;
    int stableTicks = 0;
    unsigned generation = 0;
    while (WaitForSingleObject(g_quit, 1000) == WAIT_TIMEOUT) {
        FILETIME stamp{};
        ULONGLONG size = 0;
        if (!ReadStamp(stamp, size)) continue;
        if (haveLoaded && CompareFileTime(&stamp, &loaded) == 0) continue;
        // Wait until the file stops changing, so a half-written build is never loaded.
        if (CompareFileTime(&stamp, &pending) == 0 && size == pendingSize) {
            if (++stableTicks < 2) continue;
        } else {
            pending = stamp;
            pendingSize = size;
            stableTicks = 0;
            continue;
        }
        Unload();
        stableTicks = 0;
        if (!LoadCurrent(++generation)) continue;  // copy failed: retried two ticks from now
        loaded = stamp;
        haveLoaded = true;
    }
    return 0;
}

}  // namespace

BOOL Wh_ModInit() {
    FillPaths();
    g_quit = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    g_thread = CreateThread(nullptr, 0, Watch, nullptr, 0, nullptr);
    return g_thread != nullptr;
}

void Wh_ModUninit() {
    if (g_quit) SetEvent(g_quit);
    if (g_thread) {
        WaitForSingleObject(g_thread, INFINITE);
        CloseHandle(g_thread);
    }
    Unload();
    if (g_quit) CloseHandle(g_quit);
}
