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
        // The import settings of the older models list their ids.
        Assert.DoesNotContain(scene.Entities.Keys, name => name.StartsWith("ChestOff") || name == "SM_Chest_Lock"); // off
        Assert.Matches(@"position = \(2, 0, 0\)[\s\S]*rotation = \(0, 0, 0, 1\)[\s\S]*shadowCasting = Off", scene.Entities["Chest"]);
        Assert.DoesNotContain("material", scene.Entities["Chest"]);
        // The lid keeps its place. It has a part, so it stays when it is switched off: the report names both.
        Assert.Matches(@"position = \(0, 1, 0\)[\s\S]*Materials_Unity/Paint__", scene.Entities["SM_Chest_Lid"]);
        Assert.Matches(@"position = \(4, 0, 0\)[\s\S]*enabled = false", scene.Entities["Stool"]);
        // An object with another name keeps its mesh; the bolt is in a nested prefab.
        Assert.Contains("meshName = \"SM_Chest\"", scene.Entities["Strongbox"]);
        Assert.Contains("meshName = \"SM_Chest_Lock\"", scene.Entities["Padlock"]);
        Assert.Contains("meshName = \"SM_Chest_Lock\"", scene.Entities["Bolt"]);
        Assert.Contains("SM_Knot_End", scene.Entities.Keys); // its objects are above each other

        Assert.Contains("position = (0, 0, 0)", scene.Entities["Unchanged"]);
        Assert.DoesNotContain("material", scene.Entities["Unchanged"]);
        Assert.Equal(
        [
            "prefab.override: Chest: The converter has no object for the changed m_IsActive of SM_Chest_Lid (Assets/Models/SM_Chest.fbx)",
            "prefab.override: Chest: The converter has no object for the changed m_LocalPosition.y of SM_Chest_Lock (Assets/Models/SM_Chest.fbx)",
            "prefab.override: Unchanged: The converter has no object for the changed m_IsActive (Assets/Prefabs/Lantern.prefab)",
            "prefab.override: Unchanged: The converter has no object for the changed m_LocalPosition.y (Assets/Prefabs/Lantern.prefab)",
            "prefab.override: Unchanged: The converter has no object for the changed m_Materials (Assets/Prefabs/Lantern.prefab)",
        ], scene.Report);
    }
}
