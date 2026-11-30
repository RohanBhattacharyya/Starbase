#!/usr/bin/env python3
"""Regenerates the client archive fixtures used by test/clientInstaller.test.js.

Each fixture mirrors the layout of a real OpenStarbound release asset. lzip
files are produced by re-wrapping xz's raw LZMA output in an lzip container,
so only `xz` (5.4 or newer, to verify the result) is needed:

    python3 test/fixtures/generate.py
"""
import io
import os
import random
import struct
import subprocess
import tarfile
import zipfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
MTIME = 1735689600  # 2025-01-01, keeps the output reproducible


def sample_data(seed, size):
    """Mix of repetitive text and noise, to exercise every kind of LZMA packet."""
    rng = random.Random(seed)
    words = [b'starbound', b'asset', b'pak', b'client', b'opensb', b'mod', b'\x00\x01\x02', b'\n']
    out = bytearray()
    while len(out) < size:
        if rng.random() < 0.15:
            out += bytes(rng.getrandbits(8) for _ in range(rng.randint(1, 40)))
        else:
            out += rng.choice(words)
    return bytes(out[:size])


def lzip(data, dict_log2):
    raw = subprocess.run(
        ['xz', '--format=lzma', f'--lzma1=preset=6,dict={1 << dict_log2},lc=3,lp=0,pb=2', '-c'],
        input=data, capture_output=True, check=True).stdout
    assert raw[0] == 0x5D and raw[5:13] == b'\xff' * 8, 'expected an end-of-stream marker'
    body = raw[13:]
    member = b'LZIP\x01' + bytes([dict_log2]) + body
    member += struct.pack('<IQQ', zlib.crc32(data), len(data), len(member) + 20)
    subprocess.run(['xz', '--format=lzip', '--test'], input=member, check=True)
    return member


def tar_bytes(files, root='client_distribution'):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w', format=tarfile.GNU_FORMAT) as tar:
        dirs = sorted({os.path.dirname(name) for name in files} - {''})
        for directory in [''] + dirs:
            info = tarfile.TarInfo(f'{root}/{directory}'.rstrip('/'))
            info.type, info.mode, info.mtime = tarfile.DIRTYPE, 0o755, MTIME
            tar.addfile(info)
        for name, (data, mode) in files.items():
            info = tarfile.TarInfo(f'{root}/{name}')
            info.size, info.mode, info.mtime = len(data), mode, MTIME
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def write_zip(path, files):
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as zf:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, date_time=(2025, 1, 1, 0, 0, 0))
            zf.writestr(info, data)


def write(name, data):
    with open(os.path.join(HERE, name), 'wb') as f:
        f.write(data)


def main():
    pak = sample_data(1, 200_000)
    linux = {
        'linux/starbound': (b'#!/bin/sh\necho starbound\n', 0o755),
        'linux/sbinit.config': (b'{"assetDirectories": ["../assets/"]}\n', 0o644),
        'assets/opensb.pak': (pak, 0o644),
    }
    macos = {
        'osx/Starbound.app/Contents/MacOS/starbound': (b'binary', 0o755),
        'osx/sbinit.config': (b'{}\n', 0o644),
    }

    # v0.1.15+ Linux/macOS: .tar.lz with a 4 KiB dictionary so the window wraps.
    write('linux-client.tar.lz', lzip(tar_bytes(linux), 12))
    write('macos-client.tar.lz', lzip(tar_bytes(macos), 16))

    # Two lzip members back to back, as plzip and tarlz write them.
    first, second = sample_data(2, 50_000), sample_data(3, 70_000)
    write('two-members.lz', lzip(first, 12) + lzip(second, 16))
    write('two-members.bin', first + second)

    # v0.1.14 and older Linux/macOS: .zip holding client.tar.
    write_zip(os.path.join(HERE, 'linux-client-legacy.zip'), {'client.tar': tar_bytes(linux)})

    windows = {'win/starbound.exe': b'MZ', 'win/sbinit.config': b'{}\n', 'assets/opensb.pak': pak[:1000]}
    # v0.1.14 and older Windows: files at the root of the zip.
    write_zip(os.path.join(HERE, 'windows-client-legacy.zip'), windows)
    # v0.1.15+ Windows: files under client_distribution/.
    write_zip(os.path.join(HERE, 'windows-client.zip'),
              {'client_distribution/': b'', **{f'client_distribution/{k}': v for k, v in windows.items()}})

    # A zip without client.tar or a client layout, which must not install.
    write_zip(os.path.join(HERE, 'no-client.zip'), {'readme.txt': b'nothing to see here\n'})


if __name__ == '__main__':
    main()
