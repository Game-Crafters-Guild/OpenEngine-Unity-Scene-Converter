using System.Buffers.Binary;
using System.Globalization;
using System.Numerics;
using System.Text;

namespace GameEngine.UnityConverter;

/// The 64-bit xxHash of a text (UTF-8, seed 0) as a signed decimal number, the form of a Unity file id — port of xxhash64.js.
internal static class XxHash64
{
    private const ulong kPrime1 = 11400714785074694791, kPrime2 = 14029467366897019727, kPrime3 = 1609587929392839161,
        kPrime4 = 9650029242287828579, kPrime5 = 2870177450012600261;

    public static string Of(string text)
    {
        ReadOnlySpan<byte> bytes = Encoding.UTF8.GetBytes(text);
        ulong hash = kPrime5, length = (ulong)bytes.Length;
        if (bytes.Length >= 32)
        {
            Span<ulong> lanes = [unchecked(kPrime1 + kPrime2), kPrime2, 0, unchecked(0 - kPrime1)];
            for (; bytes.Length >= 32; bytes = bytes[32..])
                for (int i = 0; i < 4; ++i) lanes[i] = Round(lanes[i], BinaryPrimitives.ReadUInt64LittleEndian(bytes[(i * 8)..]));
            hash = BitOperations.RotateLeft(lanes[0], 1) + BitOperations.RotateLeft(lanes[1], 7)
                + BitOperations.RotateLeft(lanes[2], 12) + BitOperations.RotateLeft(lanes[3], 18);
            foreach (ulong lane in lanes) hash = (hash ^ Round(0, lane)) * kPrime1 + kPrime4;
        }
        hash += length;
        for (; bytes.Length >= 8; bytes = bytes[8..])
            hash = BitOperations.RotateLeft(hash ^ Round(0, BinaryPrimitives.ReadUInt64LittleEndian(bytes)), 27) * kPrime1 + kPrime4;
        if (bytes.Length >= 4)
        {
            hash = BitOperations.RotateLeft(hash ^ (BinaryPrimitives.ReadUInt32LittleEndian(bytes) * kPrime1), 23) * kPrime2 + kPrime3;
            bytes = bytes[4..];
        }
        foreach (byte value in bytes) hash = BitOperations.RotateLeft(hash ^ (value * kPrime5), 11) * kPrime1;
        hash = (hash ^ (hash >> 33)) * kPrime2;
        hash = (hash ^ (hash >> 29)) * kPrime3;
        return ((long)(hash ^ (hash >> 32))).ToString(CultureInfo.InvariantCulture);
    }

    private static ulong Round(ulong lane, ulong input) => BitOperations.RotateLeft(lane + input * kPrime2, 31) * kPrime1;
}
