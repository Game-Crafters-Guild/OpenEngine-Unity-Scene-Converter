namespace GameEngine.UnityConverter;

/// Parts of the source that the scene goes without, because they cannot be converted — port of convert.js
/// noteLeftOut / reportLeftOutParts / convertOrLeaveOut. One bad part never stops the scene: it is left out, and the
/// report names it by its path with the reason. Parts with one reason share a line.
internal static class LeftOutParts
{
    private const int kNamedPaths = 5;
    private static readonly List<(string Kind, string Reason, List<string> Paths)> s_Parts = [];
    private static readonly Dictionary<(string Kind, string Reason), int> s_Index = [];
    private static readonly HashSet<(string Kind, string Reason, string Path)> s_Named = [];

    public static void Note(string kind, string where, string reason)
    {
        if (!s_Named.Add((kind, reason, where))) return;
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
            string more = paths.Count > kNamedPaths ? $" and {paths.Count - kNamedPaths} more" : "";
            G.NoteDropped(kind, $"{string.Join(", ", paths.Take(kNamedPaths))}{more}: {reason}", verbose);
        }
        Clear();
    }

    public static void Clear()
    {
        s_Parts.Clear();
        s_Index.Clear();
        s_Named.Clear();
    }

    // A fault of the machine, such as a full disk, or a cancelled run is no bad part and stops the run.
    public static bool IsBadPart(Exception err) => err switch
    {
        FileNotFoundException or DirectoryNotFoundException => true,
        IOException or UnauthorizedAccessException or OutOfMemoryException or OperationCanceledException or ConvertCli.ExitException => false,
        _ => true,
    };

    public static string ReasonOf(Exception err) =>
        err is FileNotFoundException or DirectoryNotFoundException ? "the package has no data for it" : err.Message;

    // Converts an asset, or returns null and names `where` in the report. The reason is kept: the next object or scene
    // that uses the asset is named too, and nothing reads the asset again.
    public static T? ConvertOrLeaveOut<T>(Ctx ctx, string asset, string kind, string where, Func<T?> convert) where T : class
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
        Note(kind, where, reason);
        return null;
    }
}
