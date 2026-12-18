#!/bin/sh
# Builds amlyrics.dll with Windhawk's bundled clang, keeps a copy in dist/ (what SETUP.bat
# installs) and drops it where the loader mod
# watches. Apple Music picks up the new build within a few seconds, no restart.
set -e
cd "$(dirname "$0")"
CC="/c/Program Files/Windhawk/Compiler/bin/clang++.exe"
OUT="$(cygpath -u "${PUBLIC:-C:\Users\Public}")/AMLyrics"
mkdir -p build dist "$OUT"
"$CC" -target x86_64-w64-mingw32 -std=c++23 -O2 -shared -static \
  -DUNICODE -D_UNICODE -DWINVER=0x0A00 -D_WIN32_WINNT=0x0A00 -DNTDDI_VERSION=0x0A000008 \
  -Wall -Wno-deprecated-declarations \
  -o build/amlyrics.dll src/amlyrics.cpp \
  -Wl,-Map=build/amlyrics.map \
  -lole32 -loleaut32 -lruntimeobject -lwindowsapp -luser32 -lkernel32
# Copy under a temporary name, then rename: the loader never sees a half-written file.
# build/amlyrics.map lists every function's offset, for reading the crash recorder's
# "amlyrics-...dll+0x..." stack lines.
cp build/amlyrics.dll dist/amlyrics.dll
cp build/amlyrics.dll "$OUT/amlyrics.dll.tmp"
mv -f "$OUT/amlyrics.dll.tmp" "$OUT/amlyrics.dll"
echo "built $(stat -c %s build/amlyrics.dll) bytes"
