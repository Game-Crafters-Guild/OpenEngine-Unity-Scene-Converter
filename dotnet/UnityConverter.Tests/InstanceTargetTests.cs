using Xunit;

namespace GameEngine.UnityConverter.Tests;

// A change of a prefab instance finds its object: in a nested prefab that no file lists, and at the root of a model. A
// change that names no object is left out and named. tests/instance-targets.test.mjs reads the same package.
public class InstanceTargetTests
{
    [Fact]
    public void AChangeGoesToItsObjectOrIsNamed()
    {
        var scene = new ConvertedPackage("instance-targets", "InstanceTargets.unity");
        foreach (string name in new[] { "InnerOff", "InnerRenamed", "InnerHidden", "InnerMoved" })
        {
            Assert.Matches(@"position = \(0, 0, 0\)[\s\S]*meshPrimitive = Cube", scene.Entities[name]);
            Assert.DoesNotContain("enabled = false", scene.Entities[name]);
        }
        Assert.Contains("meshPrimitive = Sphere", scene.Entities["NewName"]);
        Assert.Matches(@"meshPrimitive = Sphere[\s\S]*enabled = false", scene.Entities["Hidden"]);
        Assert.Contains("position = (7, 0, 0)", scene.Entities["Moved"]);
        Assert.DoesNotContain("Inner", scene.Entities.Keys); // the one that is off

        // A prefab in between removed the mesh and the inner object: a change of them does not bring them back.
        Assert.DoesNotContain("StillRemoved", scene.Entities.Keys); // nothing of it is left to draw
        Assert.DoesNotContain(scene.Entities.Values, block => block.Contains("meshPrimitive = Capsule"));

        Assert.Matches(@"position = \(0, 3, 0\)[\s\S]*Materials_Unity/Paint__[\s\S]*shadowCasting = Off", scene.Entities["Painted"]);
        Assert.Contains("position = (0, 0, 0)", scene.Entities["Unchanged"]);
        Assert.DoesNotContain("material", scene.Entities["Unchanged"]);
        Assert.Equal(
        [
            "prefab.override: Unchanged: No file lists the object with the changed m_IsActive (Assets/Prefabs/Lantern.prefab)",
            "prefab.override: Unchanged: No file lists the object with the changed m_LocalPosition.y (Assets/Prefabs/Lantern.prefab)",
            "prefab.override: Unchanged: No file lists the object with the changed m_Materials (Assets/Prefabs/Lantern.prefab)",
        ], scene.Report);
    }
}
