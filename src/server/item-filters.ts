export const COMPONENT_IDS = new Set([
  'TFT_Item_BFSword',
  'TFT_Item_RecurveBow',
  'TFT_Item_NeedlesslyLargeRod',
  'TFT_Item_TearOfTheGoddess',
  'TFT_Item_ChainVest',
  'TFT_Item_NegatronCloak',
  'TFT_Item_GiantsBelt',
  'TFT_Item_SparringGloves',
  'TFT_Item_Spatula',
  'TFT_Item_FryingPan',
]);

for (const id of [...COMPONENT_IDS]) COMPONENT_IDS.add(id.replace('TFT_Item_', 'DA_Component_'));

// Superset used when counting "completed" items on a board: components plus
// EmptyBag (a filler slot in match data, not a buildable component). Everything
// NOT in this set (finished items, radiants, artifacts, trait emblems) counts
// as completed. Shared by carry-classify, comps-example-team, and
// comp-detail-service so the three paths can never drift apart.
export const COMPONENT_ITEMS = new Set([...COMPONENT_IDS, 'TFT_Item_EmptyBag']);

// Artifact-class items are RNG acquisitions (Artifact Anvils, portals,
// augments), never craftable from components: the modern TFT_Item_Artifact_*
// pool plus the legacy Ornn families (TFT4_/TFT9_Item_Ornn*, e.g. Gold
// Collector = TFT4_Item_OrnnTheCollector) and event variants
// (TFTEventPM_Item_Artifact_*). Used to classify Library items and to keep
// artifacts out of example-board "recommended" item sets.
export const ARTIFACT_ID_RE = /^DA_Artifact_|_Item_Artifact_|_Item_Ornn/i;
export function isArtifactItem(itemId: string): boolean {
  return ARTIFACT_ID_RE.test(itemId);
}

// Set-mechanic special items — granted by a set mechanic, never craftable
// (set 17: Anima Squad cashout weapons, the Ekko Offering anomaly). They stay
// COUNTED as completed items everywhere (user ruling 2026-07-17: anima weapons
// are only played on cashout boards, so they are an identity signal, not
// noise) — this class only steers display preference away from them on
// ordinary lines. The patterns live in the per-set registry (`set-config.ts`);
// imported + re-exported here so item-classification callers keep one import
// surface (isRadiantItem / isRngAcquiredItem below compose with it).
import { isMechanicItem } from './set-config';
export { isMechanicItem };

// Radiant items — upgraded item variants, even rarer than artifacts (all
// equipped ids carry a "Radiant" token, e.g. …_Radiant / …_RadiantField).
// Anima weapons are excluded: TFT17_AnimaSquadItem_Tier2/3_RadiantField carries
// the token but is a cashout weapon, not a radiant upgrade.
export const RADIANT_ID_RE = /Radiant/i;
export function isRadiantItem(itemId: string): boolean {
  return RADIANT_ID_RE.test(itemId) && !isMechanicItem(itemId);
}

/** RNG-acquired item (artifact, radiant, or set-mechanic special) — never a
 *  plannable build, so example boards prefer sets without one (see
 *  comps-example-team). */
export function isRngAcquiredItem(itemId: string): boolean {
  return isArtifactItem(itemId) || isRadiantItem(itemId) || isMechanicItem(itemId);
}

// Thief's Gloves equips two random items every round and occupies all three
// slots, so the other ids on such a board are ephemeral randoms rather than a
// build the player chose. A PATTERN, not an id: set 18 ships it as
// `DA_ThiefsGloves` and the constant pinned to `TFT_Item_ThiefsGloves` matched
// nothing there, which is how a Kennen came to display the gloves beside two
// items no one equipped. Radiant and support variants behave the same way;
// `TFT_Item_SpellThiefsEdge` is a component that merely shares the word.
export const THIEVES_GLOVES_RE = /Thie(?:f|ve)sGloves/i;
export function isThievesGloves(itemId: string): boolean {
  return THIEVES_GLOVES_RE.test(itemId);
}

/** Completed items on a board, before the "is this a build" test. */
export function completedItems(itemIds: readonly string[]): string[] {
  return itemIds.filter((i) => !COMPONENT_ITEMS.has(i));
}

/**
 * The build a board actually represents, or null when it is not a full one.
 *
 * Two rules, both learned from display bugs. Thief's Gloves collapses to
 * itself, because the ids beside it are randoms. And a partial build is not a
 * build: grouping by exact item set fragments three-item builds across many
 * variants while two-item sets stay few, so a single two-item combination can
 * outvote every individual full build — measured on `Hunter Sivir Tristana`,
 * Sivir is fully itemised on 77% of the boards that field her and displayed two
 * items.
 */
export function completedBuild(itemIds: readonly string[], complete = 3): string[] | null {
  const done = completedItems(itemIds);
  const gloves = done.find(isThievesGloves);
  if (gloves) return [gloves];
  return done.length >= complete ? done.slice().sort() : null;
}

/**
 * Share of a unit's complete builds that must be Thief's Gloves before the
 * gloves are shown AS its build.
 *
 * Collapsing the gloves to one bucket is right — the player does not choose
 * their contents, so the alternative is fifty rows of random pairs — but it
 * makes the vote unfair: real builds fragment across variants and the gloves
 * cannot, so a collapsed bucket won the tile on units where it was 7% (Kog'Maw)
 * to 14% (Nidalee) of complete builds and the best real build was 15 boards.
 * A majority is the honest bar: most of this unit's players chose it.
 */
export const GLOVES_DISPLAY_SHARE = 0.5;

/**
 * The build to SHOW, given every complete build of one unit and how many there
 * were. Board count decides, with two demotions: an RNG acquisition (artifact,
 * radiant, set-mechanic special) is a drop rather than something the reader can
 * build, and Thief's Gloves needs a majority (see GLOVES_DISPLAY_SHARE).
 */
export function displayBuild<T extends { items: string[]; boards: number }>(
  builds: readonly T[],
  completeBoards: number,
): T | null {
  if (builds.length === 0) return null;
  const gloves = builds.filter((b) => b.items.some(isThievesGloves));
  const glovesBoards = gloves.reduce((a, b) => a + b.boards, 0);
  const eligible =
    completeBoards > 0 && glovesBoards / completeBoards > GLOVES_DISPLAY_SHARE
      ? builds
      : builds.filter((b) => !b.items.some(isThievesGloves));
  // Nothing but gloves: show them rather than nothing.
  const pool = eligible.length > 0 ? eligible : builds;
  return pool.reduce((a, b) => {
    const ar = a.items.some(isRngAcquiredItem);
    const br = b.items.some(isRngAcquiredItem);
    if (ar !== br) return ar ? b : a;
    return b.boards > a.boards ? b : a;
  });
}

/**
 * Is this id an AUGMENT rather than an equippable item?
 *
 * The set's own augments list is authoritative; the id is not. Matching
 * `/augment/i` on the id alone was wrong in both directions: it dropped
 * `DA_18_EmblemFloraFatalisAugment` — an equippable emblem, granted by an
 * augment rather than crafted from a Spatula, which 7,788 boards carry — so the
 * site rendered it as an icon-less placeholder titled "DA 18 Emblem Flora
 * Fatalis Augment"; and it kept 233 real set-18 augments (`DA_FocusedFire`,
 * `DA_Kingslayer`, …), whose ids do not contain the word at all.
 *
 * The regex survives as a backstop for the 602 other-set augments the lists do
 * not claim, minus emblems — an emblem is an equippable item however it was
 * granted. Measured against every item id ever equipped in this database: not
 * one appears in any set's augments list, so the list side drops nothing a
 * board can carry.
 */
export function isAugmentId(apiName: string, augmentIds: ReadonlySet<string>): boolean {
  return augmentIds.has(apiName) || (/augment/i.test(apiName) && !/emblem/i.test(apiName));
}

export const ITEM_JUNK =
  /Grant|Tutorial|Trainer|Encounter|Tooltip|Debug|Test|Placeholder|Consumable|Reforger|Remover|Duplicator|Magnetic|TacticianCrown|Choncc|Unstable|Component$/i;

export const ITEM_NAME_JUNK =
  /\bAnvil\b|Tome of Traits|^TFT\b|\bMode\b|^Jammed!$|^Unusable Slot$|^game_item_displayname_|^tft_item_name_/i;
