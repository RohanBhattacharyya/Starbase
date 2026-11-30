'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Writable } = require('stream');

const { createLzipDecompressStream } = require('../lzipDecoder');
const {
    getArchiveFormat,
    selectClientAsset,
    mapClientPath,
    extractClientArchive,
    verifyClientInstall
} = require('../clientInstaller');

const FIXTURES = path.join(__dirname, 'fixtures');
const fixture = name => path.join(FIXTURES, name);

// Client asset names from real OpenStarbound releases.
const RELEASE_ASSETS = {
    'v0.1.15.1': [
        'OpenStarbound-Linux-ARM-Clang-Client.tar.lz',
        'OpenStarbound-Linux-ARM-Clang-Server.tar.lz',
        'OpenStarbound-Linux-Clang-Client.tar.lz',
        'OpenStarbound-Linux-Clang-Server.tar.lz',
        'OpenStarbound-macOS-Intel-Client.tar.lz',
        'OpenStarbound-macOS-Silicon-Client.tar.lz',
        'OpenStarbound-Windows-Client.zip',
        'OpenStarbound-Windows-Installer.zip',
        'OpenStarbound-Windows-Server.zip'
    ],
    'v0.1.14': [
        'OpenStarbound-Linux-Clang-Client.zip',
        'OpenStarbound-Linux-Clang-Server.zip',
        'OpenStarbound-macOS-Intel-Client.zip',
        'OpenStarbound-macOS-Silicon-Client.zip',
        'OpenStarbound-Windows-Client.zip',
        'OpenStarbound-Windows-Installer.zip',
        'OpenStarbound-Windows-Server.zip'
    ],
    'v0.1.10': [
        'OpenStarbound-Linux-GCC-Client.zip',
        'OpenStarbound-Linux-GCC-Server.zip',
        'OpenStarbound-macOS-Intel-Client.zip',
        'OpenStarbound-macOS-Silicon-Client.zip',
        'OpenStarbound-Windows-Client.zip'
    ],
    'v0.1.9': [
        'OpenStarbound-Linux-Client.zip',
        'OpenStarbound-Linux-Server.zip',
        'OpenStarbound-Windows-Client.zip'
    ]
};

function assetsFor(versionTag) {
    return RELEASE_ASSETS[versionTag].map(name => ({ name }));
}

function select(versionTag, platform, arch) {
    return selectClientAsset(assetsFor(versionTag), { platform, arch, versionTag }).name;
}

async function tempDir(t) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'starbase-test-'));
    t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
    return dir;
}

async function decompress(filePath) {
    const chunks = [];
    await pipeline(createLzipDecompressStream(filePath), new Writable({
        write(chunk, encoding, callback) {
            chunks.push(chunk);
            callback();
        }
    }));
    return Buffer.concat(chunks);
}

async function corruptCopy(t, name, mutate) {
    const dir = await tempDir(t);
    const target = path.join(dir, name);
    const data = Buffer.from(await fs.promises.readFile(fixture(name)));
    await fs.promises.writeFile(target, mutate(data));
    return target;
}

test('asset selection: v0.1.15+ (.tar.lz) picks the build for each platform and CPU', () => {
    assert.equal(select('v0.1.15.1', 'linux', 'x64'), 'OpenStarbound-Linux-Clang-Client.tar.lz');
    assert.equal(select('v0.1.15.1', 'linux', 'arm64'), 'OpenStarbound-Linux-ARM-Clang-Client.tar.lz');
    assert.equal(select('v0.1.15.1', 'darwin', 'x64'), 'OpenStarbound-macOS-Intel-Client.tar.lz');
    assert.equal(select('v0.1.15.1', 'darwin', 'arm64'), 'OpenStarbound-macOS-Silicon-Client.tar.lz');
    assert.equal(select('v0.1.15.1', 'win32', 'x64'), 'OpenStarbound-Windows-Client.zip');
});

test('asset selection: legacy (.zip) releases still work', () => {
    assert.equal(select('v0.1.14', 'linux', 'x64'), 'OpenStarbound-Linux-Clang-Client.zip');
    assert.equal(select('v0.1.14', 'darwin', 'arm64'), 'OpenStarbound-macOS-Silicon-Client.zip');
    assert.equal(select('v0.1.14', 'win32', 'x64'), 'OpenStarbound-Windows-Client.zip');
    assert.equal(select('v0.1.10', 'linux', 'x64'), 'OpenStarbound-Linux-GCC-Client.zip');
    assert.equal(select('v0.1.9', 'linux', 'x64'), 'OpenStarbound-Linux-Client.zip');
});

test('asset selection: never picks an ARM build on x86-64 or an x86-64 build on ARM', () => {
    // Order the ARM asset first, which is what tripped up the old name check.
    const assets = [
        { name: 'OpenStarbound-Linux-ARM-Clang-Client.tar.lz' },
        { name: 'OpenStarbound-Linux-Clang-Client.tar.lz' }
    ];
    assert.equal(selectClientAsset(assets, { platform: 'linux', arch: 'x64' }).name, 'OpenStarbound-Linux-Clang-Client.tar.lz');
    assert.equal(selectClientAsset([...assets].reverse(), { platform: 'linux', arch: 'arm64' }).name, 'OpenStarbound-Linux-ARM-Clang-Client.tar.lz');
    assert.throws(() => select('v0.1.14', 'linux', 'arm64'), /does not include a Linux ARM64 client/);
});

test('asset selection: rejects unsupported CPU architectures instead of assuming x86-64', () => {
    for (const arch of ['ia32', 'arm', 'riscv64', 'ppc64', 's390x', 'loong64']) {
        assert.throws(() => select('v0.1.15.1', 'linux', arch), /does not support OpenStarbound on Linux/, arch);
    }
    assert.throws(() => select('v0.1.15.1', 'win32', 'ia32'), /does not support/);
    assert.throws(() => select('v0.1.15.1', 'freebsd', 'x64'), /not available for the "freebsd" platform/);
});

test('asset selection: reports releases without a client for this platform', () => {
    assert.throws(() => select('v0.1.9', 'darwin', 'arm64'), /v0\.1\.9 does not include a macOS ARM64 client/);
    assert.throws(() => selectClientAsset([], { platform: 'linux', arch: 'x64' }), /does not include/);
    assert.throws(() => selectClientAsset([{ name: 'OpenStarbound-Linux-Clang-Client.tar.zst' }], { platform: 'linux', arch: 'x64' }), /does not include/);
});

test('archive format detection', () => {
    assert.equal(getArchiveFormat('OpenStarbound-Linux-Clang-Client.tar.lz'), 'tar.lz');
    assert.equal(getArchiveFormat('OpenStarbound-Linux-Clang-Client.ZIP'), 'zip');
    assert.equal(getArchiveFormat('client.tar.gz'), 'tar.gz');
    assert.equal(getArchiveFormat('client.tar'), 'tar');
    assert.equal(getArchiveFormat('client.tar.xz'), null);
});

test('client paths drop the archive wrapper folder', () => {
    assert.equal(mapClientPath('client_distribution/linux/starbound'), 'linux/starbound');
    assert.equal(mapClientPath('./client_distribution/linux/starbound'), 'linux/starbound');
    assert.equal(mapClientPath('client_distribution'), '');
    assert.equal(mapClientPath('client_distribution/'), '');
    assert.equal(mapClientPath('OpenStarbound-Client-Windows/win/starbound.exe'), 'win/starbound.exe');
    assert.equal(mapClientPath('win/starbound.exe'), 'win/starbound.exe');
    assert.equal(mapClientPath('client_distribution_extra/file'), 'client_distribution_extra/file');
});

test('lzip: decodes a multi-member file', async () => {
    const expected = await fs.promises.readFile(fixture('two-members.bin'));
    assert.deepEqual(await decompress(fixture('two-members.lz')), expected);
});

test('lzip: rejects a CRC mismatch', async t => {
    const file = await corruptCopy(t, 'two-members.lz', data => {
        // The first member's CRC is the first trailer field; flip one bit of it.
        const memberSize = Number(data.readBigUInt64LE(data.indexOf('LZIP', 6) - 8));
        data[memberSize - 20] ^= 1;
        return data;
    });
    await assert.rejects(decompress(file), /CRC mismatch/);
});

test('lzip: rejects truncated and corrupt data', async t => {
    const truncated = await corruptCopy(t, 'linux-client.tar.lz', data => data.subarray(0, data.length - 1000));
    await assert.rejects(decompress(truncated), /Invalid lzip data/);

    const garbled = await corruptCopy(t, 'linux-client.tar.lz', data => {
        for (let i = 5000; i < 5100; i++) data[i] ^= 0xA5;
        return data;
    });
    await assert.rejects(decompress(garbled), /Invalid lzip data/);

    const notLzip = await corruptCopy(t, 'no-client.zip', data => data);
    await assert.rejects(decompress(notLzip), /bad magic bytes/);
});

test('extract: v0.1.15+ Linux .tar.lz', async t => {
    const dest = await tempDir(t);
    await extractClientArchive(fixture('linux-client.tar.lz'), dest, 'OpenStarbound-Linux-Clang-Client.tar.lz');
    verifyClientInstall(dest, 'linux');
    assert.equal(fs.existsSync(path.join(dest, 'client_distribution')), false);
    assert.equal(fs.statSync(path.join(dest, 'assets', 'opensb.pak')).size, 200000);
    if (process.platform !== 'win32') {
        assert.ok(fs.statSync(path.join(dest, 'linux', 'starbound')).mode & 0o100, 'starbound should be executable');
    }
});

test('extract: v0.1.15+ macOS .tar.lz', async t => {
    const dest = await tempDir(t);
    await extractClientArchive(fixture('macos-client.tar.lz'), dest, 'OpenStarbound-macOS-Silicon-Client.tar.lz');
    verifyClientInstall(dest, 'darwin');
});

test('extract: legacy Linux/macOS .zip containing client.tar', async t => {
    const dest = await tempDir(t);
    await extractClientArchive(fixture('linux-client-legacy.zip'), dest, 'OpenStarbound-Linux-Clang-Client.zip');
    verifyClientInstall(dest, 'linux');
    const fromTarLz = await tempDir(t);
    await extractClientArchive(fixture('linux-client.tar.lz'), fromTarLz, 'client.tar.lz');
    assert.deepEqual(
        await fs.promises.readFile(path.join(dest, 'assets', 'opensb.pak')),
        await fs.promises.readFile(path.join(fromTarLz, 'assets', 'opensb.pak'))
    );
});

test('extract: Windows .zip, both legacy (flat) and v0.1.15+ (client_distribution/)', async t => {
    for (const name of ['windows-client-legacy.zip', 'windows-client.zip']) {
        const dest = await tempDir(t);
        await extractClientArchive(fixture(name), dest, 'OpenStarbound-Windows-Client.zip');
        verifyClientInstall(dest, 'win32');
        assert.equal(fs.existsSync(path.join(dest, 'client_distribution')), false, name);
    }
});

test('extract: a zip without a client does not pass verification', async t => {
    const dest = await tempDir(t);
    await extractClientArchive(fixture('no-client.zip'), dest, 'OpenStarbound-Linux-Clang-Client.zip');
    assert.throws(() => verifyClientInstall(dest, 'linux'), /missing linux\/starbound, linux\/sbinit\.config/);
});

test('extract: a corrupt archive fails instead of reporting success', async t => {
    const corrupt = await corruptCopy(t, 'linux-client.tar.lz', data => data.subarray(0, 20000));
    await assert.rejects(extractClientArchive(corrupt, await tempDir(t), 'client.tar.lz'), /Invalid lzip data/);

    const notZip = await corruptCopy(t, 'two-members.bin', data => data);
    await assert.rejects(extractClientArchive(notZip, await tempDir(t), 'client.zip'));

    await assert.rejects(extractClientArchive(fixture('two-members.bin'), await tempDir(t), 'client.tar.zst'), /Unsupported client archive format/);
});

test('verify: reports what is missing for each platform', async t => {
    const dest = await tempDir(t);
    assert.throws(() => verifyClientInstall(dest, 'win32'), /missing win\/starbound\.exe/);
    assert.throws(() => verifyClientInstall(dest, 'darwin'), /missing osx\/Starbound\.app/);
});

// Optional check against a real release asset, which is too large to commit:
//   STARBASE_TEST_CLIENT_ARCHIVE=/path/to/OpenStarbound-Linux-Clang-Client.tar.lz npm test
test('extract: real OpenStarbound archive', { skip: !process.env.STARBASE_TEST_CLIENT_ARCHIVE }, async t => {
    const archive = process.env.STARBASE_TEST_CLIENT_ARCHIVE;
    const platform = /windows/i.test(archive) ? 'win32' : (/mac/i.test(archive) ? 'darwin' : 'linux');
    const dest = await tempDir(t);
    await extractClientArchive(archive, dest);
    verifyClientInstall(dest, platform);
});
