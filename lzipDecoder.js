'use strict';

// Pure-JavaScript streaming decoder for lzip (.lz) files.
//
// OpenStarbound ships its Linux and macOS clients as .tar.lz since v0.1.15.
// GNU tar can only extract those when the separate `lzip` program is
// installed, which many systems (and Starbase's AppImage) do not have, so
// Starbase decodes them itself. lzip is a thin container around a raw LZMA
// stream with fixed properties (lc=3, lp=0, pb=2) and an end-of-stream marker.
// See https://www.nongnu.org/lzip/manual/lzip_manual.html#File-format.

const fs = require('fs');
const zlib = require('zlib');
const { Readable } = require('stream');

const LZIP_MAGIC = Buffer.from('LZIP');
const HEADER_SIZE = 6;
const TRAILER_SIZE = 20;
const MIN_DICT_SIZE = 1 << 12;
const MAX_DICT_SIZE = 1 << 29;
const INPUT_CHUNK_SIZE = 1 << 20;
const OUTPUT_CHUNK_SIZE = 1 << 18;

const LC = 3;
const PB_MASK = 3; // pb = 2
const NUM_STATES = 12;
const PROB_INIT = 1024;
const MATCH_MIN_LEN = 2;
const END_POS_MODEL_INDEX = 14;
const NUM_FULL_DISTANCES = 128;
const ALIGN_BITS = 4;
const END_MARKER_DISTANCE = 0xFFFFFFFF;

// Offsets into the single probability array.
const IS_MATCH = 0;
const IS_REP = IS_MATCH + (NUM_STATES << 4);
const IS_REP_G0 = IS_REP + NUM_STATES;
const IS_REP_G1 = IS_REP_G0 + NUM_STATES;
const IS_REP_G2 = IS_REP_G1 + NUM_STATES;
const IS_REP0_LONG = IS_REP_G2 + NUM_STATES;
const POS_SLOT = IS_REP0_LONG + (NUM_STATES << 4);
const SPEC_POS = POS_SLOT + (4 << 6);
const ALIGN = SPEC_POS + NUM_FULL_DISTANCES - END_POS_MODEL_INDEX;
const LEN_CODER = ALIGN + (1 << ALIGN_BITS);
// Each length coder: choice, choice2, low[16][8], mid[16][8], high[256].
const LEN_CHOICE = 0;
const LEN_CHOICE2 = 1;
const LEN_LOW = 2;
const LEN_MID = LEN_LOW + (16 << 3);
const LEN_HIGH = LEN_MID + (16 << 3);
const LEN_CODER_SIZE = LEN_HIGH + 256;
const REP_LEN_CODER = LEN_CODER + LEN_CODER_SIZE;
const LITERAL = REP_LEN_CODER + LEN_CODER_SIZE;
const NUM_PROBS = LITERAL + (0x300 << LC);

const crc32 = typeof zlib.crc32 === 'function' ? zlib.crc32 : makeCrc32();

function makeCrc32() {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return (data, value = 0) => {
        let crc = ~value;
        for (let i = 0; i < data.length; i++) crc = table[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
        return ~crc >>> 0;
    };
}

class LzipFormatError extends Error {
    constructor(message) {
        super(`Invalid lzip data: ${message}`);
        this.name = 'LzipFormatError';
    }
}

function decodeDictionarySize(byte) {
    const base = 2 ** (byte & 0x1F);
    const size = base - (base / 16) * (byte >>> 5);
    if (base < MIN_DICT_SIZE || base > MAX_DICT_SIZE || size < MIN_DICT_SIZE) {
        throw new LzipFormatError(`unsupported dictionary size byte 0x${byte.toString(16)}`);
    }
    return size;
}

// Reads the compressed file synchronously in large chunks. Reads from a local
// file are fast, and keeping them synchronous lets the LZMA decoder stay a
// simple loop instead of a resumable state machine.
class InputReader {
    constructor(fd) {
        this.fd = fd;
        this.buffer = Buffer.allocUnsafe(INPUT_CHUNK_SIZE);
        this.length = 0;
        this.index = 0;
        this.consumed = 0; // bytes handed out so far
        this.eof = false;
    }

    fill() {
        if (this.eof) return false;
        const remaining = this.length - this.index;
        if (remaining > 0) this.buffer.copy(this.buffer, 0, this.index, this.length);
        const read = fs.readSync(this.fd, this.buffer, remaining, this.buffer.length - remaining, null);
        this.length = remaining + read;
        this.index = 0;
        if (read === 0) this.eof = true;
        return read > 0;
    }

    byte() {
        if (this.index >= this.length && !this.fill()) {
            throw new LzipFormatError('unexpected end of file');
        }
        this.consumed++;
        return this.buffer[this.index++];
    }

    // Returns up to `count` bytes without failing at end of file.
    peek(count) {
        while (this.length - this.index < count && this.fill()) { /* keep reading */ }
        return this.buffer.subarray(this.index, Math.min(this.length, this.index + count));
    }

    read(count) {
        const bytes = Buffer.from(this.peek(count));
        if (bytes.length < count) throw new LzipFormatError('unexpected end of file');
        this.index += count;
        this.consumed += count;
        return bytes;
    }
}

// Decodes one lzip member. Output is written to a circular dictionary window
// and handed out in chunks by decodeChunk().
class MemberDecoder {
    constructor(input, dictSize) {
        this.input = input;
        this.dictSize = dictSize;
        this.window = new Uint8Array(dictSize);
        this.pos = 0;          // write position in the window
        this.flushed = 0;      // window position up to which output was emitted
        this.total = 0;        // total bytes decoded in this member
        this.isFull = false;   // window has wrapped at least once
        this.crc = 0;
        this.probs = new Uint16Array(NUM_PROBS).fill(PROB_INIT);
        this.state = 0;
        this.rep0 = 0;
        this.rep1 = 0;
        this.rep2 = 0;
        this.rep3 = 0;
        this.pendingLen = 0;   // bytes of a match still to copy
        this.finished = false;

        if (input.byte() !== 0) throw new LzipFormatError('corrupt LZMA stream');
        this.code = 0;
        for (let i = 0; i < 4; i++) this.code = this.code * 256 + input.byte();
        this.range = 0xFFFFFFFF;
        if (this.code === this.range) throw new LzipFormatError('corrupt LZMA stream');
    }

    bit(index) {
        const probs = this.probs;
        const prob = probs[index];
        const bound = (this.range >>> 11) * prob;
        let result;
        if (this.code < bound) {
            this.range = bound;
            probs[index] = prob + ((2048 - prob) >>> 5);
            result = 0;
        } else {
            this.range -= bound;
            this.code -= bound;
            probs[index] = prob - (prob >>> 5);
            result = 1;
        }
        if (this.range < 0x1000000) {
            this.range *= 256;
            this.code = this.code * 256 + this.input.byte();
        }
        return result;
    }

    directBits(count) {
        let result = 0;
        for (let i = 0; i < count; i++) {
            this.range = Math.floor(this.range / 2);
            let bit = 0;
            if (this.code >= this.range) {
                this.code -= this.range;
                bit = 1;
            }
            result = result * 2 + bit;
            if (this.range < 0x1000000) {
                this.range *= 256;
                this.code = this.code * 256 + this.input.byte();
            }
        }
        return result;
    }

    bitTree(base, numBits) {
        let m = 1;
        for (let i = 0; i < numBits; i++) m = (m << 1) + this.bit(base + m);
        return m - (1 << numBits);
    }

    reverseBitTree(base, numBits) {
        let m = 1;
        let symbol = 0;
        for (let i = 0; i < numBits; i++) {
            const bit = this.bit(base + m);
            m = (m << 1) + bit;
            symbol |= bit << i;
        }
        return symbol;
    }

    decodeLength(base, posState) {
        if (this.bit(base + LEN_CHOICE) === 0) return this.bitTree(base + LEN_LOW + (posState << 3), 3);
        if (this.bit(base + LEN_CHOICE2) === 0) return 8 + this.bitTree(base + LEN_MID + (posState << 3), 3);
        return 16 + this.bitTree(base + LEN_HIGH, 8);
    }

    decodeDistance(len) {
        const lenState = len < 3 ? len : 3;
        const posSlot = this.bitTree(POS_SLOT + (lenState << 6), 6);
        if (posSlot < 4) return posSlot;
        const numDirectBits = (posSlot >>> 1) - 1;
        let dist = (2 | (posSlot & 1)) * 2 ** numDirectBits;
        if (posSlot < END_POS_MODEL_INDEX) {
            return dist + this.reverseBitTree(SPEC_POS + dist - posSlot, numDirectBits);
        }
        dist += this.directBits(numDirectBits - ALIGN_BITS) * 16;
        return dist + this.reverseBitTree(ALIGN, ALIGN_BITS);
    }

    getByte(distance) {
        let index = this.pos - distance;
        if (index < 0) index += this.dictSize;
        return this.window[index];
    }

    // Emits window[flushed, pos) and wraps the window when it is full.
    takeOutput(chunks) {
        if (this.pos > this.flushed) {
            const chunk = Buffer.from(this.window.subarray(this.flushed, this.pos));
            this.crc = crc32(chunk, this.crc);
            chunks.push(chunk);
        }
        if (this.pos === this.dictSize) {
            this.pos = 0;
            this.isFull = true;
        }
        this.flushed = this.pos;
    }

    // Decodes until about OUTPUT_CHUNK_SIZE bytes are ready or the member ends.
    // Returns the decoded data as an array of Buffers.
    decodeChunk() {
        const chunks = [];
        const window = this.window;
        const dictSize = this.dictSize;
        let produced = 0;

        while (produced < OUTPUT_CHUNK_SIZE && !this.finished) {
            const limit = Math.min(dictSize, this.flushed + OUTPUT_CHUNK_SIZE - produced);
            const start = this.pos;

            while (this.pos < limit) {
                if (this.pendingLen > 0) {
                    let src = this.pos - this.rep0 - 1;
                    if (src < 0) src += dictSize;
                    let n = Math.min(this.pendingLen, limit - this.pos);
                    this.pendingLen -= n;
                    while (n-- > 0) {
                        window[this.pos++] = window[src++];
                        if (src === dictSize) src = 0;
                    }
                    continue;
                }

                const posState = (this.total + this.pos - start) & PB_MASK;
                const state = this.state;

                if (this.bit(IS_MATCH + (state << 4) + posState) === 0) {
                    const prevByte = this.pos > 0
                        ? window[this.pos - 1]
                        : (this.isFull ? window[dictSize - 1] : 0);
                    const base = LITERAL + 0x300 * (prevByte >>> (8 - LC));
                    let symbol = 1;
                    if (state >= 7) {
                        let matchByte = this.getByte(this.rep0 + 1);
                        do {
                            const matchBit = (matchByte >>> 7) & 1;
                            matchByte <<= 1;
                            const bit = this.bit(base + ((1 + matchBit) << 8) + symbol);
                            symbol = (symbol << 1) | bit;
                            if (matchBit !== bit) break;
                        } while (symbol < 0x100);
                    }
                    while (symbol < 0x100) symbol = (symbol << 1) | this.bit(base + symbol);
                    window[this.pos++] = symbol - 0x100;
                    this.state = state < 4 ? 0 : (state < 10 ? state - 3 : state - 6);
                    continue;
                }

                let len;
                if (this.bit(IS_REP + state) !== 0) {
                    if (this.total + this.pos - start === 0 && !this.isFull) {
                        throw new LzipFormatError('repeated match before any data');
                    }
                    if (this.bit(IS_REP_G0 + state) === 0) {
                        if (this.bit(IS_REP0_LONG + (state << 4) + posState) === 0) {
                            this.state = state < 7 ? 9 : 11;
                            window[this.pos] = this.getByte(this.rep0 + 1);
                            this.pos++;
                            continue;
                        }
                    } else {
                        let dist;
                        if (this.bit(IS_REP_G1 + state) === 0) {
                            dist = this.rep1;
                        } else {
                            if (this.bit(IS_REP_G2 + state) === 0) {
                                dist = this.rep2;
                            } else {
                                dist = this.rep3;
                                this.rep3 = this.rep2;
                            }
                            this.rep2 = this.rep1;
                        }
                        this.rep1 = this.rep0;
                        this.rep0 = dist;
                    }
                    len = this.decodeLength(REP_LEN_CODER, posState);
                    this.state = state < 7 ? 8 : 11;
                } else {
                    this.rep3 = this.rep2;
                    this.rep2 = this.rep1;
                    this.rep1 = this.rep0;
                    len = this.decodeLength(LEN_CODER, posState);
                    this.state = state < 7 ? 7 : 10;
                    this.rep0 = this.decodeDistance(len);
                    if (this.rep0 === END_MARKER_DISTANCE) {
                        if (this.code !== 0) throw new LzipFormatError('corrupt end of LZMA stream');
                        this.finished = true;
                        break;
                    }
                    const available = this.isFull ? dictSize : this.total + this.pos - start;
                    if (this.rep0 >= available) throw new LzipFormatError('match distance out of range');
                }
                this.pendingLen = len + MATCH_MIN_LEN;
            }

            produced += this.pos - this.flushed;
            this.total += this.pos - start;
            this.takeOutput(chunks);
        }
        return chunks;
    }
}

// Returns a Readable stream of the decompressed contents of an lzip file.
// Multi-member files (as written by plzip/tarlz) are supported.
function createLzipDecompressStream(filePath) {
    let fd = null;
    let input = null;
    let member = null;
    let memberStart = 0;
    let membersDecoded = 0;

    function closeFile() {
        if (fd !== null) {
            fs.closeSync(fd);
            fd = null;
        }
    }

    function startMember() {
        memberStart = input.consumed;
        const header = input.read(HEADER_SIZE);
        if (!header.subarray(0, 4).equals(LZIP_MAGIC)) throw new LzipFormatError('bad magic bytes');
        if (header[4] !== 1) throw new LzipFormatError(`unsupported version ${header[4]}`);
        member = new MemberDecoder(input, decodeDictionarySize(header[5]));
    }

    function finishMember() {
        const trailer = input.read(TRAILER_SIZE);
        const crc = trailer.readUInt32LE(0);
        const dataSize = Number(trailer.readBigUInt64LE(4));
        const memberSize = Number(trailer.readBigUInt64LE(12));
        if (crc !== (member.crc >>> 0)) throw new LzipFormatError('CRC mismatch (the download may be corrupt)');
        if (dataSize !== member.total) throw new LzipFormatError('decompressed size mismatch');
        if (memberSize !== input.consumed - memberStart) throw new LzipFormatError('member size mismatch');
        member = null;
        membersDecoded++;
    }

    function hasAnotherMember() {
        // Like lzip itself, ignore trailing data that is not another member.
        const next = input.peek(LZIP_MAGIC.length);
        return next.length === LZIP_MAGIC.length && next.equals(LZIP_MAGIC);
    }

    let scheduled = false;

    return new Readable({
        highWaterMark: OUTPUT_CHUNK_SIZE,
        read() {
            // Decode on a later turn of the event loop so that a long
            // decompression never starves timers, IPC or progress updates.
            if (scheduled) return;
            scheduled = true;
            setImmediate(() => {
                scheduled = false;
                if (!this.destroyed) decodeMore.call(this);
            });
        },
        destroy(error, callback) {
            try { closeFile(); } catch { /* already reporting an error */ }
            callback(error);
        }
    });

    function decodeMore() {
        try {
            if (input === null) {
                fd = fs.openSync(filePath, 'r');
                input = new InputReader(fd);
                startMember();
            }
            for (;;) {
                if (member) {
                    const chunks = member.decodeChunk();
                    if (member.finished) finishMember();
                    let wantsMore = true;
                    for (const chunk of chunks) wantsMore = this.push(chunk);
                    // Yield after every chunk; read() is called again when the
                    // consumer wants more data.
                    if (chunks.length > 0 && (member || !wantsMore)) return;
                    if (member) continue;
                }
                if (hasAnotherMember()) {
                    startMember();
                    continue;
                }
                if (membersDecoded === 0) throw new LzipFormatError('no members found');
                closeFile();
                this.push(null);
                return;
            }
        } catch (error) {
            closeFile();
            this.destroy(error);
        }
    }
}

module.exports = {
    createLzipDecompressStream,
    LzipFormatError
};
