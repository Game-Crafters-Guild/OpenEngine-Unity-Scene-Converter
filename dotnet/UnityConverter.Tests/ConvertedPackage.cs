using System.Text.Json;
using System.Text.RegularExpressions;
using GameEngine.UnityConverter;
using Xunit;

namespace GameEngine.UnityConverter.Tests;

/// One scene of an extracted package under tests/fixtures, converted through the command line, as the editor does. With several
/// scenes, one run converts them all, and this is the last one.
internal sealed class ConvertedPackage
{
    public readonly List<string> Report; // `kind: detail`
    public readonly List<JsonElement> Entries; // the same lines as the summary has them
    public readonly List<string> Groups; // `effect: title: count` of each kind in the report
    public readonly Dictionary<string, string> Entities = []; // name -> the lines of the entity
    public readonly Dictionary<string, JsonElement> Materials = [];

    public ConvertedPackage(string name, params string[] scenes)
    {
        string project = Directory.CreateTempSubdirectory(name).FullName;
        try
        {
            var stdout = new StringWriter();
            var stderr = new StringWriter();
            int code = ConvertCli.RunWithIO(["--pkg", Path.Combine(AppContext.BaseDirectory, "SharedFixtures", name), .. scenes.SelectMany(scene => new[] { "--scene", scene }),
                "--project", project, "--png", "--json"], stdout, stderr);
            Assert.True(code == 0, stderr.ToString());
            JsonElement record = JsonDocument.Parse(stdout.ToString().Trim().Split('\n')[^1]).RootElement.GetProperty("scenes").EnumerateArray().Last();
            Entries = [.. record.GetProperty("dropped").EnumerateArray()];
            Report = [.. Entries.Select(d => $"{d.GetProperty("kind").GetString()}: {d.GetProperty("detail").GetString()}")];
            Groups = [.. Entries
                .GroupBy(d => $"{d.GetProperty("effect").GetString()}: {d.GetProperty("title").GetString()}")
                .Select(group => $"{group.Key}: {group.Sum(d => d.GetProperty("count").GetInt32())}")];
            foreach (string block in File.ReadAllText(record.GetProperty("output").GetString()!).Split("[entity ")[1..])
                Entities[Regex.Match(block, "Name\\.value = \"(.*)\"").Groups[1].Value] = block;
            string materials = Path.Combine(project, "assets", "Materials_Unity");
            foreach (string file in Directory.Exists(materials) ? Directory.GetFiles(materials, "*.material") : [])
            {
                JsonElement material = JsonDocument.Parse(File.ReadAllText(file)).RootElement;
                Materials[material.GetProperty("materialName").GetString()!] = material;
            }
        }
        finally
        {
            Directory.Delete(project, true);
        }
    }
}
