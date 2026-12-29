'use strict';

// The 64-bit xxHash of a text (UTF-8, seed 0) as a signed decimal number, the form of a Unity file id.
const kMask = (1n << 64n) - 1n;
const kPrimes = [11400714785074694791n, 14029467366897019727n, 1609587929392839161n, 9650029242287828579n, 2870177450012600261n];
const rotate = (value, bits) => ((value << bits) | (value >> (64n - bits))) & kMask;
const round = (lane, input) => rotate((lane + input * kPrimes[1]) & kMask, 31n) * kPrimes[0] & kMask;

function xxHash64(text) {
    const bytes = Buffer.from(text, 'utf8');
    let at = 0, hash = kPrimes[4];
    if (bytes.length >= 32) {
        const lanes = [(kPrimes[0] + kPrimes[1]) & kMask, kPrimes[1], 0n, (kMask + 1n - kPrimes[0]) & kMask];
        for (; at + 32 <= bytes.length; at += 32)
            for (let i = 0; i < 4; i++) lanes[i] = round(lanes[i], bytes.readBigUInt64LE(at + i * 8));
        hash = (rotate(lanes[0], 1n) + rotate(lanes[1], 7n) + rotate(lanes[2], 12n) + rotate(lanes[3], 18n)) & kMask;
        for (const lane of lanes) hash = ((hash ^ round(0n, lane)) * kPrimes[0] + kPrimes[3]) & kMask;
    }
    hash = (hash + BigInt(bytes.length)) & kMask;
    for (; at + 8 <= bytes.length; at += 8)
        hash = (rotate(hash ^ round(0n, bytes.readBigUInt64LE(at)), 27n) * kPrimes[0] + kPrimes[3]) & kMask;
    if (at + 4 <= bytes.length) {
        hash = (rotate(hash ^ (BigInt(bytes.readUInt32LE(at)) * kPrimes[0] & kMask), 23n) * kPrimes[1] + kPrimes[2]) & kMask;
        at += 4;
    }
    for (; at < bytes.length; at++) hash = rotate(hash ^ (BigInt(bytes[at]) * kPrimes[4] & kMask), 11n) * kPrimes[0] & kMask;
    hash = (hash ^ (hash >> 33n)) * kPrimes[1] & kMask;
    hash = (hash ^ (hash >> 29n)) * kPrimes[2] & kMask;
    return BigInt.asIntN(64, hash ^ (hash >> 32n)).toString();
}

module.exports = { xxHash64 };
