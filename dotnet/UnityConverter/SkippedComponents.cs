namespace GameEngine.UnityConverter;

/// The components that the engine scene goes without: class id -> the kind of the report, and the reason. The report
/// names each object of the scene that has one and is on. Must match kSkippedComponents of convert.js.
internal static class SkippedComponents
{
    public static readonly Dictionary<string, (string Kind, string Reason)> kReports = new()
    {
        ["218"] = ("terrain.leftOut", "a terrain is not converted, so its ground is missing, with the trees and details on it, if it has any"),
        ["137"] = ("mesh.skinned", "a skinned mesh is not converted, so a character, a cloth or another moving model is missing"),
        ["198"] = ("particles.leftOut", "a particle system is not converted"),
        ["96"] = ("renderer.leftOut", "a trail is not converted"),
        ["102"] = ("renderer.leftOut", "a text in the scene is not converted"),
        ["120"] = ("renderer.leftOut", "a line is not converted"),
        ["212"] = ("renderer.leftOut", "a sprite is not converted"),
        ["227"] = ("renderer.leftOut", "a billboard is not converted"),
        ["2083052967"] = ("particles.leftOut", "a visual effect is not converted"),
        ["20"] = ("camera.leftOut", "a camera is not converted"),
        ["54"] = ("component.leftOut", "a Rigidbody is not converted"),
        ["64"] = ("component.leftOut", "a MeshCollider is not converted"),
        ["65"] = ("component.leftOut", "a BoxCollider is not converted"),
        ["82"] = ("component.leftOut", "an AudioSource is not converted"),
        ["95"] = ("component.leftOut", "an Animator is not converted"),
        ["111"] = ("component.leftOut", "an Animation is not converted"),
        ["135"] = ("component.leftOut", "a SphereCollider is not converted"),
        ["136"] = ("component.leftOut", "a CapsuleCollider is not converted"),
        ["143"] = ("component.leftOut", "a CharacterController is not converted"),
        ["154"] = ("component.leftOut", "a TerrainCollider is not converted"),
        ["182"] = ("component.leftOut", "a WindZone is not converted"),
        ["215"] = ("component.leftOut", "a ReflectionProbe is not converted"),
        ["220"] = ("component.leftOut", "a LightProbeGroup is not converted"),
    };

    public static bool Contains(string? classId) => classId != null && kReports.ContainsKey(classId);
}
