# FFmpeg LGPL-2.1-or-later Source Availability & Dynamic Relinking Notice

Locally built `t8gnull` desktop application bundles package the Electron / Chromium
runtime, which dynamically links FFmpeg (`libffmpeg.dylib` on macOS, `libffmpeg.so` on
Linux, `ffmpeg.dll` on Windows) licensed under the GNU Lesser General Public License
version 2.1 or later (`LGPL-2.1-or-later`).

## License Text

The verbatim GNU Lesser General Public License v2.1 text is shipped alongside this file in
`LICENSE-FFMPEG` (and inside `LICENSES.chromium.html` in the Electron bundle).

## Source Code Availability (LGPL-2.1 §6)

`t8gnull` is distributed strictly as source code and does not distribute prebuilt binaries.
When you build a desktop bundle locally from source, the corresponding source code for
Electron's FFmpeg shared library is publicly available from:

- Upstream FFmpeg: https://git.ffmpeg.org/ffmpeg.git
- Chromium FFmpeg fork & build configs: https://chromium.googlesource.com/chromium/third_party/ffmpeg
- Electron source & FFmpeg build configuration: https://github.com/electron/electron

## Relinking / Replacing the Shared Library (LGPL-2.1 §6(b))

`libffmpeg` is dynamically loaded as a separate shared library inside the locally built
Electron application bundle:

- macOS: `t8gnull.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib`
- Linux: `libffmpeg.so` in the Electron application directory
- Windows: `ffmpeg.dll` in the Electron application directory

You may replace this shared library with a compatible ABI-matching build of FFmpeg built
from source under the LGPL-2.1-or-later terms. On macOS, re-sign the local bundle with
`codesign --force --deep --sign - t8gnull.app` after replacing the shared library.
