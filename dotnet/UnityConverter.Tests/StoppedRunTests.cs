using System.Text.Json;
using GameEngine.UnityConverter;
using Xunit;

namespace GameEngine.UnityConverter.Tests;

/// Under --json, a run that stops gives its reason as the last line of stdout. The editor shows it to the user.
public class StoppedRunTests
{
    private static (int Code, string Stdout, string Stderr) Run(params string[] args)
    {
        var stdout = new StringWriter();
        var stderr = new StringWriter();
        int code = ConvertCli.RunWithIO(args, stdout, stderr);
        return (code, stdout.ToString(), stderr.ToString());
    }

    private static string ReasonOf(string stdout)
    {
        JsonElement last = JsonDocument.Parse(stdout.Trim().Split('\n')[^1]).RootElement;
        Assert.Equal("error", last.GetProperty("phase").GetString());
        return last.GetProperty("reason").GetString()!;
    }

    [Fact]
    public void ADamagedPackageGivesTheReasonApartFromTheCallStack()
    {
        string damaged = Path.Combine(Path.GetTempPath(), $"Damaged-{Guid.NewGuid():N}.unitypackage");
        File.WriteAllBytes(damaged, [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff]);
        try
        {
            (int code, string stdout, string stderr) = Run("--list-scenes", damaged, "--json");
            Assert.Equal(1, code);
            string reason = ReasonOf(stdout);
            Assert.Equal($"{damaged} is damaged or is not a .unitypackage file. Export the package again. "
                + "If its content is larger than 2 GB, extract it with tar -xzf and give the folder instead.", reason);
            Assert.Contains(nameof(InvalidDataException), stderr); // the words of the decompressor
            Assert.Contains("   at ", stderr);
        }
        finally
        {
            File.Delete(damaged);
        }
    }

    [Fact]
    public void APackageThatAnotherProgramHoldsIsNotCalledDamaged()
    {
        string held = Path.Combine(Path.GetTempPath(), $"Held-{Guid.NewGuid():N}.unitypackage");
        using var holder = new FileStream(held, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 4096, FileOptions.DeleteOnClose);
        Assert.Equal($"{held} cannot be read: another program may use it. Close that program and try again.",
            ReasonOf(Run("--list-scenes", held, "--json").Stdout));
    }

    [Fact]
    public void AnotherFileIsNamedAsNoPackage()
    {
        string other = Path.Combine(Path.GetTempPath(), "notes.txt");
        Assert.Equal($"'{other}' is not a .unitypackage file and not the folder of an extracted package",
            ReasonOf(Run("--list-scenes", other, "--json").Stdout));
    }

    [Fact]
    public void AWrongArgumentIsNamed()
    {
        Assert.Equal("Unknown arg: stray", ReasonOf(Run("stray", "--json").Stdout));
        string gone = Path.Combine(Path.GetTempPath(), "gone");
        Assert.Equal($"'{gone}' is not a .unitypackage file and not the folder of an extracted package",
            ReasonOf(Run("--pkg", gone, "--scene", "Alpha.unity", "--json").Stdout));
    }

    [Fact]
    public void WithoutJsonOnlyStderrHasTheReason()
    {
        string other = Path.Combine(Path.GetTempPath(), "notes.txt");
        (int code, string stdout, string stderr) = Run("--list-scenes", other);
        Assert.Equal(1, code);
        Assert.Equal("", stdout);
        Assert.Contains("ERROR: ", stderr);
    }
}
