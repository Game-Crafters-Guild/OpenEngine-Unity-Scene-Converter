using System.Text.RegularExpressions;
using Xunit;

namespace GameEngine.UnityConverter.Tests;

// A light that a prefab instance switches off, changes or removes stays so in the scene, and the other instances of the
// prefab keep theirs. tests/instance-lights.test.mjs reads the same package.
public class InstanceLightTests
{
    private const string kUnshadowed = "type = 1; color = (1, 0.5, 0.25); intensity = 200000; intensityUnit = Candela; range = 5; castsShadows = ";
    private const string kLamp = kUnshadowed + "true; shadowResolutionTier = 3";

    private static string Light(ConvertedPackage scene, string name) => string.Join("; ",
        Regex.Matches(scene.Entities[name], @"^Light\.(\w+ = .*)$", RegexOptions.Multiline).Select(m => m.Groups[1].Value));

    [Fact]
    public void AnInstanceDecidesAboutItsOwnLight()
    {
        var scene = new ConvertedPackage("instance-lights", "InstanceLights.unity");
        Assert.Equal(kLamp, Light(scene, "Unchanged"));
        Assert.Equal(kLamp + "; enabled = false", Light(scene, "Off"));
        Assert.Equal("type = 1; color = (0.1, 0.2, 0.3); intensity = 50000; intensityUnit = Candela; range = 3; castsShadows = true; shadowResolutionTier = 1", Light(scene, "Changed"));
        Assert.Equal(kUnshadowed + "false", Light(scene, "NoShadows"));
        Assert.Equal("", Light(scene, "SpotToPoint"));
        Assert.Equal("type = 1; color = (1, 0.5, 0.25); intensity = 300000; intensityUnit = Candela; range = 7; castsShadows = false", Light(scene, "Spot"));
        Assert.False(scene.Entities.ContainsKey("Removed"));
        // The change of the removed light does not reach the light that a prefab in between put in its place.
        Assert.Equal("type = 1; color = (1, 0.5, 0.25); intensity = 500000; intensityUnit = Candela; range = 6; castsShadows = false", Light(scene, "Swapped"));
        Assert.Equal(kLamp + "; enabled = false", Light(scene, "Lamp")); // in a nested prefab, by its unlisted id
        Assert.Equal(kLamp + "; enabled = false", Light(scene, "ListedOff"));
        Assert.Equal(kLamp + "; enabled = false", Light(scene, "BareLamp")); // the light of BareRemoved is gone
        Assert.Equal(["light.leftOut: Off/Spot, Changed/Spot, NoShadows/Spot, Removed/Spot, SpotToPoint and 6 more: a spot light or an area light is not converted"], scene.Report);
    }
}
