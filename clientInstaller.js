'use strict';

// Selecting, extracting and verifying OpenStarbound client release archives.
//
// OpenStarbound has shipped its clients in several layouts:
//   - Linux/macOS up to v0.1.14: a .zip holding client.tar, whose files live
//     under client_distribution/.
//   - Linux/macOS from v0.1.15: a .tar.lz whose files live under
//     client_distribution/.
//   - Windows up to v0.1.14: a .zip with win/, assets/ ... at its root.
//   - Windows from v0.1.15: a .zip whose files live under client_distribution/.
// Every format is unpacked so that win/, linux/ or osx/ ends up directly
// inside the instance directory. This module has no Electron dependency so it
// can be unit tested with plain Node.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');
const tar = require('tar-fs');
const { createLzipDecompressStream } = require('./lzipDecoder');

const SUPPORTED_ARCHES = ['x64', 'arm64'];

const PLATFORM_NAMES = {
    win32: 'Windows',
    darwin: 'macOS',
    linux: 'Linux'
};

// Files that must exist after extraction for an instance to be launchable.
const REQUIRED_CLIENT_FILES = {
    win32: ['win/starbound.exe', 'win/sbinit.config'],
    darwin: ['osx/Starbound.app', 'osx/sbinit.config'],
    linux: ['linux/starbound', 'linux/sbinit.config']
};

// Top-level folders that OpenStarbound archives have wrapped the client in.
const WRAPPER_DIRECTORY = /^(?:\.\/)?(?:client_distribution|OpenStarbound-Client-Windows)(?:\/|$)/;

function getArchiveFormat(fileName) {
    const name = fileName.toLowerCase();
    if (name.endsWith('.zip')) return 'zip';
    if (name.endsWith('.tar.lz')) return 'tar.lz';
    if (name.endsWith('.tar.gz') || name.endsWith('.tgz')) return 'tar.gz';
    if (name.endsWith('.tar')) return 'tar';
    return null;
}

function nameTokens(fileName) {
    return fileName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function isArmBuild(tokens) {
    return tokens.some(token => token === 'arm' || token === 'arm64' || token === 'aarch64');
}

function formatArch(arch) {
    return arch === 'x64' ? 'x86-64' : arch.toUpperCase();
}

// Picks the client asset for this machine from a GitHub release's assets.
function selectClientAsset(assets, { platform, arch, versionTag = 'this release' }) {
    const platformName = PLATFORM_NAMES[platform];
    if (!platformName) {
        throw new Error(`OpenStarbound clients are not available for the "${platform}" platform.`);
    }
    if (!SUPPORTED_ARCHES.includes(arch)) {
        throw new Error(`Starbase does not support OpenStarbound on ${platformName} with ${formatArch(arch)} CPUs. Only x86-64 and ARM64 are supported.`);
    }

    const clientAssets = (assets || []).filter(asset => {
        const tokens = nameTokens(asset.name);
        return tokens.includes('client') && getArchiveFormat(asset.name) !== null;
    });

    let matches;
    if (platform === 'win32') {
        // OpenStarbound only ships an x86-64 Windows build; Windows on ARM runs it under emulation.
        matches = clientAssets.filter(asset => nameTokens(asset.name).includes('windows'));
    } else if (platform === 'darwin') {
        const variant = arch === 'arm64' ? 'silicon' : 'intel';
        matches = clientAssets.filter(asset => {
            const tokens = nameTokens(asset.name);
            return tokens.includes('macos') && tokens.includes(variant);
        });
    } else {
        matches = clientAssets.filter(asset => {
            const tokens = nameTokens(asset.name);
            return tokens.includes('linux') && isArmBuild(tokens) === (arch === 'arm64');
        });
    }

    if (matches.length === 0) {
        const target = platform === 'win32' ? platformName : `${platformName} ${formatArch(arch)}`;
        throw new Error(`OpenStarbound ${versionTag} does not include a ${target} client. Try a different version.`);
    }
    return matches[0];
}

// Maps a path inside a release archive to its path inside the instance.
function mapClientPath(entryName) {
    return entryName.replace(/\\/g, '/').replace(WRAPPER_DIRECTORY, '');
}

function createTarExtractor(destDir) {
    return tar.extract(destDir, {
        map: header => {
            header.name = mapClientPath(header.name);
            if (header.type === 'link' && header.linkname) header.linkname = mapClientPath(header.linkname);
            return header;
        }
    });
}

function resolveInside(destDir, relativePath) {
    const root = path.resolve(destDir);
    const target = path.resolve(root, relativePath);
    if (target !== root && !target.startsWith(root + path.sep)) {
        throw new Error(`Archive entry "${relativePath}" would extract outside the instance folder.`);
    }
    return target;
}

function openZip(zipPath) {
    return new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
            if (err) reject(err);
            else resolve(zipfile);
        });
    });
}

function readZipEntries(zipfile) {
    return new Promise((resolve, reject) => {
        const entries = [];
        zipfile.on('entry', entry => {
            entries.push(entry);
            zipfile.readEntry();
        });
        zipfile.once('end', () => resolve(entries));
        zipfile.once('error', reject);
        zipfile.readEntry();
    });
}

function openZipEntry(zipfile, entry) {
    return new Promise((resolve, reject) => {
        zipfile.openReadStream(entry, (err, stream) => {
            if (err) reject(err);
            else resolve(stream);
        });
    });
}

async function extractZip(zipPath, destDir) {
    const zipfile = await openZip(zipPath);
    try {
        const entries = await readZipEntries(zipfile);
        if (entries.length === 0) throw new Error('The downloaded client archive is empty.');

        // Linux and macOS zips wrap a tarball so that file permissions survive.
        const tarball = entries.find(entry => /(^|\/)client\.tar$/.test(entry.fileName));
        if (tarball) {
            await pipeline(await openZipEntry(zipfile, tarball), createTarExtractor(destDir));
            return;
        }

        for (const entry of entries) {
            const relativePath = mapClientPath(entry.fileName);
            if (!relativePath) continue;
            const target = resolveInside(destDir, relativePath);
            if (relativePath.endsWith('/')) {
                await fs.promises.mkdir(target, { recursive: true });
                continue;
            }
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await pipeline(await openZipEntry(zipfile, entry), fs.createWriteStream(target));
        }
    } finally {
        zipfile.close();
    }
}

// Unpacks a client archive into destDir. `archiveName` (the release asset's
// file name) decides the format, so the local file can be named anything.
async function extractClientArchive(archivePath, destDir, archiveName = path.basename(archivePath)) {
    const format = getArchiveFormat(archiveName);
    await fs.promises.mkdir(destDir, { recursive: true });

    switch (format) {
        case 'zip':
            return extractZip(archivePath, destDir);
        case 'tar.lz':
            return pipeline(createLzipDecompressStream(archivePath), createTarExtractor(destDir));
        case 'tar.gz':
            return pipeline(fs.createReadStream(archivePath), zlib.createGunzip(), createTarExtractor(destDir));
        case 'tar':
            return pipeline(fs.createReadStream(archivePath), createTarExtractor(destDir));
        default:
            throw new Error(`Unsupported client archive format: ${archiveName}`);
    }
}

// Throws if the extracted client is missing files needed to launch it.
function verifyClientInstall(destDir, platform) {
    const required = REQUIRED_CLIENT_FILES[platform];
    if (!required) throw new Error(`Unsupported platform: ${platform}`);
    const missing = required.filter(file => !fs.existsSync(path.join(destDir, file)));
    if (missing.length > 0) {
        throw new Error(`The downloaded client is incomplete or has an unexpected layout (missing ${missing.join(', ')}).`);
    }
}

module.exports = {
    getArchiveFormat,
    selectClientAsset,
    mapClientPath,
    extractClientArchive,
    verifyClientInstall
};
