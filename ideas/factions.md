# Factions — Identity & Lore Notes

Moving away from direct StarCraft archetypes toward three distinct mind/body philosophies, silhouettes, and economies.

## Roster at a Glance

| Faction (Short) | Mind Model | Core Currency | Resource Philosophy | Evac Mechanic | Macro Style |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Terrophage** (`phage`) | Hive mind of **many organisms** (living plague) | **Sludge / Slurry** | **Digests / un-refines** everything into slurry (highest yield from **Meat** / corpses) | Deploys as a **Creep Heart** (drifts to creep centroid); on evac, merged units/buildings sink into creep, creep withdraws into the Heart, and the Heart **lumbers to the exit** escorted by un-merged units | Wants to **become the map**: floods fastest via living terrain; protect the Creep Heart |
| **The Rigs** (`rig`) | **Individuals** reporting to **The Firm** | **Cash / Credits** | **Zero refining** — hauls & sells raw materials wholesale to The Firm (best payout on **Metals / Crystal**) | Calls armored **Freight / Cash Truck** from Evac (small dispatch fee), loads up, escorts back out | Wants to **mine the map**: permanent sites, Factorio-style logistics, defenses & transport vehicles |
| **Monolith** (`mono`) | **One mind, many bodies** (AI / cosmic horror) | **Smart Mass** | **Refines** non-life into its perceived ultimate liquid metal (best yield from **Crystal / Metals**) | Splits & fuses liquid-metal pools holding the exact Mass to save and marches those forms out | Wants to **empty the map and leave**: nomadic pools, zero factories, mind-level upgrades |
| **The Prototypes** (`proto`) | Tutorial / greybox testbed | **Crystal** *(baseline)* | Simple baseline RTS economy | Standard unit retreat through Evac tile | Clean onboarding faction (potential scrappy 4th faction later) |

> **Shared Economy Design Principle:** Every faction converts raw map resources (`Crystal`, `Meat`, `Metals`) into **one core currency** (`Slurry`, `Cash`, `Mass`) used for both units and tech tree unlocks. This avoids single-resource soft-locks and unit-variant bloat while preserving strong biome/target asymmetry through **conversion efficiency** and **evacuation mechanics**.

## Terrophage (`phage`)
- Plant/insectoid ecology rather than pure sci-fi bugs: living terrain (rename "creep" later — TBD) doubles as territory/economy connectors, and new unlocks/structures bloom like flowers.
- Collects **meat** as its signature organic salvage.
- Fast propagation, swarm volume, living structures with per-building spread (`creep_radius`).
- **Open terrain-storage & spreading questions:**
  - Explore making the connected living terrain act as **unified material storage**, acting as **one collective fungal mind** rather than independent hives. If severed by an enemy, candidate behaviors to explore (TBD): proportional split vs. gradual decay of cut-off segments vs. severed colonies turning feral/hostile NPCs (re-conquerable) vs. bursting into scouts trying to scatter/reconnect.
  - Relocation trade-off: maybe buildings cannot revert cleanly, or moving leaves a fragile stalk/flower behind that holds territory until destroyed.
  - **Battlefield cleanup & "Growth":** Corpses resting on living terrain absorb into it automatically — sprout cheap/weak wide-radius buildings over battlefields to swallow salvage, then either haul out (mobile base / heavy transport, name TBD) or link back to the main network via a **Growth** ability that sprouts cheap/free weak edge flowers outward to bridge bases.

## The Rigs (`rig`)
- Independent humans defined by the hardware they surround themselves with — boxy, grounded industrial silhouettes that read cleanly against `phage` organics and `mono` chrome.
- **Worker / Boss dynamic:** Field crews operate permanent installations, haul logistics, and fight cosmic horrors over crystals while answering to **The Firm** (distant executive/owner entity — deadpan, blue-collar sci-fi humor rather than preachy messaging).
- Expands through **defensive fortifications** and escalating industry (graduating from hand-mining to Factorio-style operations).
- **Relocation fantasy:** Intentionally slower/clunkier to relocate early than `mono` or `phage` — driven by logistics buildings and specialized transport vehicles. Late-game payoff: copy/relocate whole building clusters (either pack/break down for vehicle transport, or load/lift intact structures to a new site).
- Collects a **wider variety of metals** as faction-specific salvage.
- **Economy twist (explore):** Instead of building directly out of raw local crystal, `rig` crews may **haul crystal to sell to The Firm** for cash/credits — then buy scrap metal, prefabs, upgrades, or **mercenaries** (or keep direct crystal-to-metal exchange as an option). Ties the corporate lore straight into gameplay and contrasts sharply with `phage` biomass and `mono` mass.

## Monolith (`mono` — "The Endless Form")
- Single AI / cosmic-horror consciousness communicating across its bodies via some sci-fi wave link.
- **Unit terminology:** Call its units **"forms"** or **"shapes"** rather than traditional units.
- **Nomadic logistics:** All parts move (or morph into moving forms; TBD whether *every* form is mobile). No permanent home base or factories — all tech upgrades improve the **mind**, enabling any pool anywhere to morph into unlocked shapes on the spot.
- **Nanobot pools & density bounds:** Variable pools of living liquid metal with a **minimum viable concentration** (below which a fragment isn't a viable unit) and a **maximum size** (above which nanobot density degrades into noise).
- **No permanent home base or factories:** Everything moves. All tech upgrades improve the **mind**, enabling any pool anywhere to morph into unlocked shapes on the spot.
- **Nomadic satellite banks:** Satellite pools safeguard stored mass or roam separately to consume non-life resources while scout/strike pools probe enemies.
- **Split & recombine:** Pools devour crystals/materials to gain mass, split into scouts, or fuse into heavier forms dynamically.
- **Distinct material & evacuation style:** Converts gathered materials into mass; evac/return presentation should reflect fluid absorption/condensing rather than crawling organisms or dropships.

### Open Balance & Design Questions
- Should Monolith occupy a classic elite/high-tech niche or something weirder and more fluid?
- What is the **maximum mass** cap for a single Monolith body?
- **Dense blob problem:** What happens when a super-dense mass blob rushes an enemy base and splits into many units at once? How do we keep that terrifying *and* fair (split cooldown, heat/stability cost, vulnerability window while reforming, or mass-loss penalty)?
- How do all three factions interact on shared maps with unique materials (e.g., Monolith converting Meat/Metals into Mass at different efficiencies)?
