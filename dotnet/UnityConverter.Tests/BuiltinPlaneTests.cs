using Xunit;

namespace GameEngine.UnityConverter.Tests;

// A builtin plane of the source is 10 x 10 units, and the plane of the engine is 1 x 1. tests/builtin-plane.test.mjs
// reads the same package.
public class BuiltinPlaneTests
{
    [Fact]
    public void APlaneHasTheSizeOfTheSource()
    {
        var scene = new ConvertedPackage("builtin-plane", "BuiltinPlane.unity");
        Assert.Matches(@"scale = \(20, 3, 5\)[\s\S]*meshPrimitive = Plane", scene.Entities["Floor"]);
        Assert.Matches(@"scale = \(10, 1, 10\)[\s\S]*meshPrimitive = Plane", scene.Entities["Shelf"]); // the object below it is off

        // An object below a plane keeps its place and its size.
        Assert.Contains("scale = (1, 1, 1)", scene.Entities["Table"]);
        Assert.DoesNotContain("MeshRenderer", scene.Entities["Table"]);
        Assert.Matches(@"scale = \(10, 1, 10\)[\s\S]*meshPrimitive = Plane[\s\S]*shadowCasting = On", scene.Entities["Table [plane]"]);
        Assert.Matches(@"position = \(2, 0, 3\)[\s\S]*scale = \(1, 1, 1\)", scene.Entities["Cup"]);
    }
}
