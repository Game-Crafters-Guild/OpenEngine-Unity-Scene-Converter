namespace GameEngine.UnityConverter;

/// Parts of the source that the scene goes without, because they cannot be converted — port of convert.js
/// noteLeftOut / reportLeftOutParts / convertOrLeaveOut. One bad part never stops the scene: it is left out, and the
/// report names it by its path with the reason. Parts with one reason share a line. Several objects can have one path,
/// so an object is counted by its `id`, once for each reason.
internal static class LeftOutParts
{
    private const int kNamedPaths = 5;
    private static readonly List<(string Kind, string Reason, List<string> Paths)> s_Parts = [];
    private static readonly Dictionary<(string Kind, string Reason), int> s_Index = [];
    private static readonly HashSet<(string Kind, string Reason, string Id)> s_Noted = [];

    public static void Note(string kind, string where, string reason, string? id = null)
    {
        if (!s_Noted.Add((kind, reason, id ?? where))) return;
        if (!s_Index.TryGetValue((kind, reason), out int index))
        {
            index = s_Parts.Count;
            s_Index.Add((kind, reason), index);
            s_Parts.Add((kind, reason, []));
        }
        s_Parts[index].Paths.Add(where);
    }

    public static void Report(bool verbose)
    {
        foreach ((string kind, string reason, List<string> paths) in s_Parts)
        {
            var named = paths.GroupBy(path => path).Take(kNamedPaths).Select(parts => (Path: parts.Key, Count: parts.Count())).ToList();
            int more = paths.Count - named.Sum(part => part.Count);
            string names = string.Join(", ", named.Select(part => part.Count > 1 ? $"{part.Path} x {part.Count}" : part.Path));
            string where = $"{names}{(more > 0 ? $" and {more} more" : "")}";
            G.NoteDropped(kind, $"{where}: {reason}", verbose, paths.Count, new DroppedParts(where, reason));
        }
        Clear();
    }

    public static void Clear()
    {
        s_Parts.Clear();
        s_Index.Clear();
        s_Noted.Clear();
    }

    // A fault of the machine, such as a full disk, or a cancelled run is no bad part and stops the run.
    public static bool IsBadPart(Exception err) => err switch
    {
        EndOfStreamException => true,
        IOException or UnauthorizedAccessException or OutOfMemoryException or OperationCanceledException or ConvertCli.ExitException => false,
        _ => true,
    };

    public static string ReasonOf(Exception err) => err
        is NullReferenceException or InvalidCastException or KeyNotFoundException or IndexOutOfRangeException or ArgumentException or FormatException or OverflowException
        ? $"Fault of the converter, please report it: {err.Message}" : err.Message;

    // The file with the data of an asset. Missing data is a bad part, so it is checked here: a later error of the file
    // system is a fault of the machine.
    public static string AssetFile(PkgEntry entry)
    {
        string file = Js.PathJoin(entry.Dir, "asset");
        return File.Exists(file) ? file : throw new InvalidDataException("the package has no data for the file");
    }

    public static string ReadAsset(PkgEntry entry) => Js.ReadFileUtf8(AssetFile(entry));

    // Copies the data of an asset into the project. A copy that stops leaves no part of the file: the next run takes a
    // file that is there for whole.
    public static void CopyAsset(PkgEntry entry, string dest)
    {
        if (File.Exists(dest)) return;
        string source = AssetFile(entry);
        Directory.CreateDirectory(Js.PathDirname(dest));
        try { File.Copy(source, dest); }
        catch
        {
            File.Delete(dest);
            throw;
        }
    }

    // Converts an asset, or returns null and names `where` in the report. The reason is kept: the next object or scene
    // that uses the asset is named too, and nothing reads the asset again.
    public static T? ConvertOrLeaveOut<T>(Ctx ctx, string asset, string kind, string where, Func<T?> convert, string? id = null) where T : class
    {
        if (!ctx.BrokenAssets.TryGetValue(asset, out string? reason))
        {
            try { return convert(); }
            catch (Exception err) when (IsBadPart(err))
            {
                reason = ReasonOf(err);
                ctx.BrokenAssets.Add(asset, reason);
            }
        }
        Note(kind, where, reason, id);
        return null;
    }
}
