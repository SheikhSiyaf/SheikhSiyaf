# Coastal Empire

Single-player 3D open-world business life game in the browser (Three.js, TypeScript, Vite). No server.
Separate from Nusuh Books (the rest of this repository): its standing and accounting rules are not game design,
and game code stays inside coastal-empire/.

## How we work
- One milestone at a time. Show the plan first; after building, run it, fix errors, say how to open it.

## Future game rules (saved for later; do not build until asked)
- Start with little money; earn through jobs and businesses.
- First businesses: car rental, cafe, clothing brand.
- A business adviser suggests options with cost, profit and risks.
- A failed business is put up for sale and may fetch zero. Jobs are always available to restart.
- Profits buy vehicles, houses and interiors.
- Real place and road names, but invented businesses and people.

## Milestone 1: the map (current; nothing else)
- OpenStreetMap data for Udupi, Manipal and Malpe (roads, coastline, water, building outlines), downloaded once and
  stored in the project.
- Keep the real layout. Fill missing buildings with simple low-poly ones and say where.
- Third-person character, WASD, a test vehicle, mini map, area names.
- Load only nearby parts of the map; smooth on a normal laptop.
- Show "© OpenStreetMap contributors" linking to https://www.openstreetmap.org/copyright.
