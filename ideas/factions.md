# Factions — Identity & Lore Notes

Moving away from direct StarCraft archetypes toward three distinct mind/body philosophies, silhouettes, and economies.

## Triad at a Glance

| Faction | Mind Model | Silhouette & Visual Feel | Unique Material | Macro Style |
| :--- | :--- | :--- | :--- | :--- |
| **Terrophage** | Hive mind of **many organisms** (living plague) | Plant/fungal footholds blooming into fleshy monsters | **Meat** | Floods across the map fastest; creep network; re-absorption (live/dead TBD vs. Monolith) |
| **Humans** *(name TBD — celebrate individuality)* | **Individuals** | Boxy, industrial armor, rigs & vehicles | **Metals** (wider variety) | **Industry & engineering:** graduates from workers to Factorio-style mining ops; fortifications & transports; ironically the most adaptable |
| **Monolith** | **One mind, many bodies** (AI / cosmic horror) | Liquid metal / chrome mercury puddles & shifting forms | **Smart Mass** (consumes non-life) | Elite role; scout puddle eats crystal to grow mass, splits/recombines, and morphs into heavier forms |

> **Development bridge — Tutorial / Greybox Faction:** Before implementing radical faction asymmetry, author simple color-coded shapes representing a stripped-down baseline faction (enemy = tinted version) to lock down shared controls, ECS tuning, map transitions, tip rework, hauling, and RimWorld zoning.

## Terrophage
- Plant/insectoid ecology rather than pure sci-fi bugs: creeping roots and veins double as territory/economy connectors, and new unlocks/structures bloom like flowers.
- Collects **meat** as its signature organic salvage.
- Fast propagation, swarm volume, living mobile buildings.

## Humans
- Individual actors with higher per-unit investment.
- Boxy, grounded industrial silhouettes designed to read cleanly against Terrophage organic shapes and Monolith chrome.
- Expands through **defensive fortifications** rather than rapid unit flood; dedicated transport vehicles move buildings.
- Collects a **wider variety of metals** as faction-specific salvage.

## Monolith ("One and Many")
- Single AI / cosmic-horror consciousness inhabiting variable pools of liquid metal.
- **Mass-as-everything:** Scout unit is a silver puddle of mercury. Melting down crystals/materials increases mass.
- **Split & recombine:** Bodies can split into smaller units (scouts) or fuse into heavier forms requiring more mass — and separate bodies can recombine on the fly.
- **Hub concept:** Home base is a pool of smart mass / data warehouse rather than a traditional factory cluster.
- **Distinct material & evacuation style:** Converts gathered materials into mass; evac/return presentation should reflect fluid absorption/condensing rather than crawling organisms or dropships.

### Open Balance & Design Questions
- Should Monolith occupy a classic elite/high-tech niche or something weirder and more fluid?
- What is the **maximum mass** cap for a single Monolith body?
- **Dense blob problem:** What happens when a super-dense mass blob rushes an enemy base and splits into many units at once? How do we keep that terrifying *and* fair (split cooldown, heat/stability cost, vulnerability window while reforming, or mass-loss penalty)?
- How do all three factions interact on shared maps with unique materials (e.g., Monolith converting Meat/Metals into Mass at different efficiencies)?
