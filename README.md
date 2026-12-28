# Mars Rally

Drive, race and build anywhere on Mars. The whole planet is there: 18 m terrain and orbital photos stream in as you go,
and everything finer (rocks, ripples, craters, ledges) is generated on the spot.

Three.js draws it. Rust, compiled to WebAssembly, does the rest: elevation decoding, terrain meshes, level of detail,
vehicle physics, route planning, opponents and race logic.

![Three cars side by side on a dirt track through Juventae Chasma](docs/race.jpg)

| | |
|---|---|
| ![Eight cars in different colours, each with a name tag](docs/friends.jpg) Up to eight friends in one room | ![A town with ring roads, towers, domes and a launch pad inside a race track](docs/town.jpg) Build a town, then race round it |
| ![The same kind of town at night, windows and street lamps lit](docs/night.jpg) After dark | ![Mars from space beside the menu](docs/planet.jpg) Click anywhere on the planet to land there |
| ![The car in a canyon with Phobos above the ridge](docs/phobos.jpg) Phobos over Juventae Chasma | ![The car on white ice with dust devils far off](docs/ice.jpg) Ice in Korolev crater, dust devils far off |

## Run it

Needs Node 22+, Rust, and `rustup target add wasm32-unknown-unknown`.

```sh
npm install
npm run dev        # builds the Rust core, then http://localhost:5173
npm run build      # static site in dist/
npm start          # serves dist/ on port 4173 (or $PORT), with the rooms for playing together
```

Any web host can serve `dist/`, but playing together needs `npm run dev` or `npm start`, which carry the room server.

After changing Rust code run `npm run wasm` (the dev server reloads by itself).

## What there is to do

| Mode | |
|---|---|
| Roam | Go anywhere from any spot you click. Jumps are measured. |
| Circuit, Sprint | Courses planned over the real terrain, graded into dirt tracks with jumps, against up to five rivals and your own ghost |
| Trek | A long route between two places, found by A* around cliffs and craters |
| Mars Cup | Five circuits, points for each |
| Build | Roads that cut and fill the ground, 14 kinds of building, traffic, rockets. Race any track you close into a loop. *Grow a town here* builds one for you. *Share* copies a link that holds the whole town. |
| Robots | Eleven real rovers and landers to find, where they really stand |

Keys: `W A S D` or arrows, `Space` handbrake, `Shift` boost, `C` view, `R` reset, `T` time of day, `Z` zoom, `L` lights,
`M` map, `G` guide line, `H` hide display, `N` sound, `Esc` pause. **Controls** has a profile for the arrow keys alone and
lets you change every driving key. The builder keeps its own keys. Gamepads and touch work too.

## Playing together

**Play with friends** opens a room for up to eight; send the link or the five-letter code. Whoever came first chooses where
everyone goes, in any mode except the cup. Races wait until all have landed and start on one clock; opponents drive along.
In a town everybody builds at once, and some can drive while others build. Latecomers land beside the rest.

On a home network friends open `http://<your address>:5173`. Over the internet, run `npm start` on a server or behind a
tunnel and share that address.

Each page simulates its own car and sends it 20 times a second; the others move it on to the present by a shared clock.
One page drives the opponents and another takes over when it leaves. `server/relay.mjs` only passes messages on and stores
nothing. It trusts the players: a doctored page could cheat. Traffic in towns is each player's own.

Links: `?a=lat,lon&b=lat,lon` opens a trek (the same form MarsGPS uses), `?at=lat,lon` a spot; add
`&mode=free|circuit|sprint|build`, `&room=CODE`, `&hour=0..24`, `&q=low|medium|high`, and `&go` to start at once.

## How it fits together

```
core/src            Rust
  geo.rs            planet-centred f64 vectors, the cube-sphere quadtree
  dem.rs            GeoTIFF tile decoding, tile cache, smooth sampling of the elevation pyramid
  surface.rs        relief, craters, ripples, ledges and rock density below 18 m, as pure functions of place
  edits.rs          roads, pads, ramps and dirt tracks that reshape the ground
  mesh.rs           a tile's vertices, morph targets, traced sun shadows, open sky, rocks
  world.rs          what to draw and fetch, ground height, rocks, solid buildings
  car.rs, race.rs   vehicle dynamics; course, opponents, laps, other people's cars
  route.rs          A* and course building
src                 TypeScript
  planet.ts         tiles on screen; terrain.worker.ts and photo.worker.ts feed it; net.ts reads the 1.4 TB file by ranges
  shaders.ts        one atmosphere shared by ground, rocks, dust and sky
  city.ts, city-models.ts, builder.ts    towns
  room.ts           the connection to a room, who is in it, the shared clock
  input.ts          key profiles, gamepad, touch
  main.ts           screens and the frame loop
server/relay.mjs    rooms, on the same port as the page
tools               asset bakers (textures, scans, place names, base globe) and the drive test
```

Two ideas carry most of it:

- **One height function.** Meshes, wheels, rocks and roads all ask the same Rust code how high the ground is, so what you
  see is what you drive on.
- **The camera is the origin.** Positions are f64 metres from the planet's centre; only offsets from the camera reach the
  GPU. With a reversed float depth buffer that holds a windscreen and a canyon wall 100 km off in one scene.

## Tests

```sh
npm test                     # Rust: decoding, tile seams, poles, physics, races on one and two machines; then the relay
npm run test:drive           # headless Chrome: drives, races, builds, plays together (GPU=1 to use a graphics card)
npm run test:drive friends   # only some of it: free, circuit, sprint, trek, pole, town, friends, builders, keys
cargo test --release --manifest-path core/Cargo.toml pace -- --ignored --nocapture   # how opponents fare per course
```

## Data

The page needs a network connection to S3 and Esri. Without it the bundled 9 km planet and generated detail still work.

- **Elevation:** MESA v1, 18 m. Mitchell et al. (2026), Planetary DEMs, MIT, via the
  [Registry of Open Data on AWS](https://registry.opendata.aws/mesa-mars-dem/), CC BY 4.0. Resampled, with detail added.
- **Orbital photos:** Global CTX Mosaic, NASA/JPL/MSSS/The Murray Lab, streamed from Esri.
  Dickson et al. (2024), [doi:10.1029/2024EA003555](https://doi.org/10.1029/2024EA003555).
- **Colour:** Viking MDIM 2.1 colorized mosaic, NASA/JPL/USGS, public domain.
- **Names:** IAU/USGS Gazetteer of Planetary Nomenclature. **Rover positions:** NASA/JPL-Caltech.
- **Ground and rock scans:** [Poly Haven](https://polyhaven.com), CC0.

Inspired by [MarsGPS](https://marsgps.org). It shares that site's public data sources, not its code or models.

Not real: the car's grip and thrusters, everything smaller than 18 m, and the size and speed of the moons (12 and 20 times
too large, 12 times too fast, so you can see them). Gravity is Mars's own 3.71 m/s².
