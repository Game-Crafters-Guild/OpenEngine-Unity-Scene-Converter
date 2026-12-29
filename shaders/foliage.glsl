// Surface shader: foliage with leaves and wood in one mesh.
//
// The vertex color selects the side: blue above 0.5 is leaf, the rest is wood (trunk, branch, stem). A mesh without
// vertex colors is all leaf. Each side has its own texture, normal map, tint and roughness. The alpha of the texture
// cuts the card out at the material's alphaCutoff.
//
// The tint of a side varies over the world: a fine noise mixes its variation color with its base color, and on leaves
// a coarse noise mixes in a third color. The converter writes the same color three times when the source has no variation.
//
// @texture albedoMap      srgb
// @texture normalMap      linear
// @texture trunkMap       srgb
// @texture trunkNormalMap linear
//
// @property color baseColor           "Leaf Color"        default=1,1,1,1 group=Leaf
// @property color leafVariation       "Leaf Variation"    default=1,1,1 group=Leaf tooltip="the leaf color where the fine noise is low"
// @property color leafWideVariation   "Wide Variation"    default=1,1,1 group=Leaf tooltip="the leaf color where the coarse noise is high"
// @property bool  leafTextured        "Texture Color"     default=true group=Leaf tooltip="off: the texture gives only the cut-out"
// @property float leafNormalStrength  "Normal Strength"   default=0 range=0,2 group=Leaf tooltip="0 leaves the normal map out"
// @property float roughness           "Roughness"         default=0.8 range=0,1 group=Leaf
// @property float metallic            "Metallic"          default=0 range=0,1 group=Leaf
// @property color trunkColor          "Trunk Color"       default=1,1,1 group=Trunk
// @property color trunkVariation      "Trunk Variation"   default=1,1,1 group=Trunk tooltip="the trunk color where the fine noise is low"
// @property bool  trunkTextured       "Texture Color"     default=true group=Trunk tooltip="off: the texture gives only the cut-out"
// @property float trunkNormalStrength "Normal Strength"   default=0 range=0,2 group=Trunk tooltip="0 leaves the normal map out"
// @property float trunkRoughness      "Roughness"         default=0.8 range=0,1 group=Trunk
// @property float trunkMetallic       "Metallic"          default=0 range=0,1 group=Trunk
// @property float fineCellsPerMeter   "Fine Noise"        default=0 range=0,8 group=Variation tooltip="noise cells per meter; 0 switches the noise off"
// @property float wideCellsPerMeter   "Coarse Noise"      default=0 range=0,8 group=Variation tooltip="noise cells per meter; 0 switches the noise off"
// @property color topColor            "Top Color"         default=1,1,1 group=Top tooltip="the color of leaves that face up"
// @property float topAmount           "Top Amount"        default=0 range=0,4 group=Top tooltip="0 switches the top color off"
// @property float topExponent         "Top Falloff"       default=1 range=0,16 group=Top

#include "Includes/integer_hash.glsl"
#include "Includes/world_pattern.glsl"

// The noise repeats after this many cells, so its phase stays exact at any distance from the world origin.
const int kFoliageNoisePeriod = 256;
// The highest value of the noise. The source adds three octaves with 1/2, 1/4 and 1/8; this one octave has their range.
const float kFoliageNoiseRange = 0.875;

float GE_FoliageCell(ivec2 cell)
{
    ivec2 wrapped = cell & (kFoliageNoisePeriod - 1);
    return GE_HashUnit(uint(wrapped.x + wrapped.y * kFoliageNoisePeriod));
}

// Smooth noise in the ground plane, 0 to kFoliageNoiseRange. It is 0 when it is off.
float GE_FoliageNoise(vec3 positionRelWS, float cellsPerMeter)
{
    if (cellsPerMeter <= 0.0)
        return 0.0;
    float periodsPerMeter = cellsPerMeter / float(kFoliageNoisePeriod);
    vec3 phase = positionRelWS * periodsPerMeter + GE_SectorOriginPatternCoordinate3(GE_SurfaceOriginSector(), periodsPerMeter);
    vec2 cells = phase.xz * float(kFoliageNoisePeriod);
    ivec2 cell = ivec2(floor(cells));
    vec2 weight = smoothstep(0.0, 1.0, cells - vec2(cell));
    float noise = mix(mix(GE_FoliageCell(cell), GE_FoliageCell(cell + ivec2(1, 0)), weight.x),
                      mix(GE_FoliageCell(cell + ivec2(0, 1)), GE_FoliageCell(cell + ivec2(1, 1)), weight.x), weight.y);
    return noise * kFoliageNoiseRange;
}

// Spreads the noise around the middle gray, so that most of the surface has one color or the other.
float GE_FoliageContrast(float noise, float contrast)
{
    const float kMiddleGray = 0.2176;
    return clamp((noise - kMiddleGray) * contrast + kMiddleGray, 0.0, 1.0);
}

SurfaceOutput EvaluateSurface(SurfaceInput sIn)
{
    SurfaceOutput o = DefaultSurfaceOutput();
    bool isLeaf = sIn.vertexColor.b > 0.5;

    vec2 leafUv = GE_TransformUV(sIn.uv0, sIn.textureST[GE_TEXSLOT_albedoMap], sIn.textureST2[GE_TEXSLOT_albedoMap]);
    vec2 trunkUv = GE_TransformUV(sIn.uv0, sIn.textureST[GE_TEXSLOT_trunkMap], sIn.textureST2[GE_TEXSLOT_trunkMap]);
    vec4 leaf = texture(albedoMap, leafUv);
    vec4 trunk = texture(GE_USER_TEXTURE(trunkMap), trunkUv);

    float fine = GE_FoliageContrast(GE_FoliageNoise(sIn.positionRelWS, Props.fineCellsPerMeter), 2.0);
    vec3 normalWS = normalize(sIn.normalWS);
    vec3 color;
    if (isLeaf)
    {
        float wide = GE_FoliageContrast(GE_FoliageNoise(sIn.positionRelWS, Props.wideCellsPerMeter), 4.0);
        color = mix(mix(Props.leafVariation, Props.baseColor.rgb, fine), Props.leafWideVariation, wide);
        if (Props.leafTextured)
            color *= leaf.rgb;
        if (Props.topAmount > 0.0)
            color = mix(color, Props.topColor, clamp(pow(max(normalWS.y, 0.0001), Props.topExponent) * Props.topAmount, 0.0, 1.0));
    }
    else
    {
        color = mix(Props.trunkVariation, Props.trunkColor, fine);
        if (Props.trunkTextured)
            color *= trunk.rgb;
    }

    o.baseColor = color;
    o.opacity = isLeaf ? leaf.a : trunk.a;
    o.roughness = isLeaf ? Props.roughness : Props.trunkRoughness;
    o.metallic = isLeaf ? Props.metallic : Props.trunkMetallic;
    o.normalWS = normalWS;

#ifdef HAS_TANGENT
    // Both sides are read outside the branch on the side: a texture read needs the neighbor pixels.
    vec4 leafNormal = vec4(0.5, 0.5, 1.0, 1.0);
    vec4 trunkNormal = leafNormal;
    if (Props.leafNormalStrength > 0.0)
        leafNormal = texture(normalMap, GE_TransformUV(sIn.uv0, sIn.textureST[GE_TEXSLOT_normalMap], sIn.textureST2[GE_TEXSLOT_normalMap]));
    if (Props.trunkNormalStrength > 0.0)
        trunkNormal = texture(GE_USER_TEXTURE(trunkNormalMap), GE_TransformUV(sIn.uv0, sIn.textureST[GE_TEXSLOT_trunkNormalMap], sIn.textureST2[GE_TEXSLOT_trunkNormalMap]));
    vec3 tangentNormal = GE_DecodeTangentNormal(isLeaf ? leafNormal : trunkNormal);
    float normalStrength = isLeaf ? Props.leafNormalStrength : Props.trunkNormalStrength;
    o.normalWS = normalize(sIn.TBN * vec3(tangentNormal.xy * normalStrength, tangentNormal.z));
#endif

    return o;
}
