/**
 * The game's English names of its areas, by the part of the tag after "SW.Area.". An area that is not
 * here has the name of its closest parent. Areas of developers are left out on purpose.
 */
const NAMES = new Map(
	Object.entries({
		"Camp.A1": "Squid Coast",
		Carapace: "Humbler Huskland",
		"Carapace.A1.CarapaceInterior": "Humbler Husk",
		DeepDark: "The Deep Dark",
		"DeepDark.Boss": "The Deep Dark (dungeon)",
		"DeepDark.Dungeons": "The Deep Dark (dungeon)",
		"DeepDark.T1": "The Deep Dark (dungeon)",
		"DeepDark.Tutorial": "The Deep Dark (dungeon)",
		Desert: "Frozen Highlands",
		"Desert.A1.Basement": "Fishing Hut",
		"Desert.A1.FortHalls": "Frozen Fortress",
		"Desert.A1.FortressInt": "Frozen Fortress",
		"Desert.A1.IceCaves": "Ice Cave",
		"Desert.A1.SecretIntsSM": "Ice Caves",
		"Desert.A1.SecretIntsSM.FortTrap_Int": "Frozen Fortress",
		"Desert.A1.ShipInt": "Shipwreck",
		"Desert.A1.TinyTower1": "Enchanter's Library",
		"Desert.A1.TinyTower2": "Evoker's Library",
		"Desert.A1.TinyTower3": "Illusioner's Library",
		"Desert.A1.Tower": "Frozen Fortress",
		"Desert.A1.TwoEndTower": "Library Towers",
		Forest: "Howling Woods",
		"Forest.A1.SpiderCaves": "Spider Caves",
		"Forest.A1.Underwell": "Wishing Well",
		"Forest.A1.WitchInt": "Witch's Hut",
		"Forest.A2": "Deadleaf Forest",
		"Forest.A2.WoodlandMansionInt": "Mudgloom Manor",
		Init: "Starting area",
		Lush: "Lush Caves",
		Meadow: "Singer's Meadow",
		"Meadow.A2": "Lullaby Hills",
		"Meadow.A2.FortressInt": "Illager Stronghold",
		"Meadow.A2.MeadowFortress": "Illager Stronghold",
		"Meadow.Boss": "The Sift",
		"Meadow.T1": "The Sift",
		Mines: "Interior Mines",
		Overworld: "Overworld",
		Peaks: "Cinder Crags",
		Plains: "Honeycomb Fields",
		"Plains.A2": "Rainy Plains",
		"Plains.A2.BossArena": "The Supreme Evoker's Tower",
		"Plains.A2.BossTower": "The Supreme Evoker's Tower",
		"Plains.A2.CampTower": "Orange Tower",
		"Plains.A2.NoteblockRoom": "The Supreme Evoker's Tower",
		"Plains.A2.RavagerTower": "White Tower",
		"Plains.A2.StorageTower": "Red Tower",
		Ravines: "Ravines",
		SiftThreeConnection: "Humbler Huskland",
		Town: "Brave Haven",
		Wellspring: "Wellspring",
	}),
);

const PREFIX = "SW.Area.";

/** The name of an area or of its closest parent with a name. */
export function areaName(tag: string): string | undefined {
	if (!tag.startsWith(PREFIX)) return undefined;
	let key = tag.slice(PREFIX.length);
	while (!NAMES.has(key)) {
		const end = key.lastIndexOf(".");
		if (end < 0) return undefined;
		key = key.slice(0, end);
	}
	return NAMES.get(key);
}
