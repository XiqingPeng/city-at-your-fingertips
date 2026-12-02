# A City at Your Fingertips · Pixel City

Pixel City opens in Canal Quarter. The selected neighborhood stays on screen until you choose another in **Map**. You can explore it with a mouse or turn on hand tracking in **Gestures**.

## Start

On Windows, double-click `启动城市Demo.cmd`. To serve the project yourself, run this in the repository and open <http://localhost:8000> in Chrome or Edge.

```sh
python -m http.server 8000 --bind 127.0.0.1
```

## Pixel City neighborhoods

In **Map**, choose **Next neighborhood** to cycle through Canal Quarter, Lantern Heights and Orchard Commons. From a real map, **Pixel City** returns to the last generated neighborhood. Scene changes dissolve over 2.2 seconds, or switch immediately with reduced motion enabled.

The three neighborhoods share a 72-unit square board. In Canal Quarter, four bridges connect gabled rowhouses, market streets and planted quays. Lantern Heights has stepped terraces, lit spires and outer boulevards. In Orchard Commons, cottages and blossom groves ring the glasshouse and its octagonal walks. The renderer, pixel fonts and featured real maps ship with the exhibit.

## Explore a real place

Open **Map** and pick a neighborhood to see its saved 2 × 2 km model. The six choices are Tokyo’s Shiba Park, Shanghai’s Lujiazui, Singapore’s Marina Bay, the Eiffel Tower in Paris, New York’s Flatiron District and the Rialto Bridge in Venice. Open **Custom map area** and select **Shanghai · 8 × 8 km** to see the wider Huangpu River area. These seven maps ship with the exhibit.

For a different square, open **Custom map area**, move the pin or enter coordinates, choose a width of 0.5, 1, 2, 4 or 8 km and select **Load selected area**.

Custom areas request OpenFreeMap tiles that cover the full selected square. The loader uses less detailed tiles when the square exceeds the detailed tile budget. Those tiles omit individual building heights. Squares up to 4 km can also fall back to read-only Overpass servers. Live maps sample up to 1,800 buildings and 5,000 road segments across the square. Areas with sparse map data or too many tiles, particularly at high latitudes, may require a different pin position or size. A failed or cancelled request leaves the current scene visible.

Map extracts include source URLs, their release date, attribution and license in `map-data/`. They use data from OpenStreetMap contributors under the ODbL, and the OpenMapTiles schema as served by OpenFreeMap. [OpenStreetMap copyright](https://www.openstreetmap.org/copyright) · [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) · [OpenMapTiles](https://openmaptiles.org/) · [OpenFreeMap](https://openfreemap.org/)

Pixel trees grow in open spaces between mapped footprints, roads and water. Their placement is procedural and repeats when you reload the same area. **Relative elevation** positions trees, buildings and road segments at sampled ground heights. Missing building heights are estimated. Recognized towers use original stylized models. Other named landmarks can be highlighted. [AWS Terrain Tiles / Mapzen](https://registry.opendata.aws/terrain-tiles/)

## Interact

- Open **Gestures**, select **Start camera** and allow access. The page preloads the MediaPipe runtime and model in the background. It checks the model before caching it for later visits. Camera frames are processed on the device. A luminous point cloud follows each hand.
- Show one open hand and pump it upward again and again to keep growing the skyline. The return stroke keeps the height. Hold still for a moment, then press down repeatedly to lower it. Make a fist to stop. This works in imagined neighborhoods and real maps.
- Move both open palms in the same direction to orbit. Spread them apart to zoom in or bring them closer to zoom out. You can orbit and zoom in one motion.
- Sweep an open palm to your left to grow trees. Pause for about half a second, then sweep right to reduce tree cover. Generated neighborhoods also change building density and regrow houses on cleared lots. On real maps the sweep adjusts trees around the mapped buildings.
- **Gestures** includes four animated examples and a **Replay** button. Point at a control and pinch or hold to activate it. To scroll a short drawer, point at its upper or lower edge.
- **Map** has quick actions for night mode, resetting the view and cycling palettes. Open **More controls** for building height, forest, terrain, landmarks, top view and exports. Generated neighborhoods also have a density slider. With a mouse, drag to orbit, scroll to zoom and right-drag to pan.
- **Image** exports a PNG. **STL** produces a single-color mesh. **Color 3MF** preserves material colors at a default base width of 160 mm. Each export captures the visible model when clicked. Inspect overlapping solids and thin details in your slicer and assign the 3MF colors to physical filaments.

Three.js 0.170.0 and OrbitControls use the MIT license. The Latin subsets of Press Start 2P and DotGothic16 use the SIL Open Font License. Distribution notices accompany the files under `vendor/`.

## Tests

Run `node --test test-gestures.mjs test-tour.mjs test-map-data.mjs test-hand-startup.mjs` for gesture mapping, manual neighborhood switching, building regrowth, map data and camera startup. The camera tests exercise permission, caching, mirror failures and cancellation with synthetic streams and a test recognizer.

The older Playwright suite in `browser-checks.cjs` includes assertions for the previous HUD, automatic playback and two-hand zoom controls. It uses a synthetic video stream. Its default URL is `http://localhost:8000/`. Set `PIXEL_CITY_URL` to test another local port.

```sh
npm install --no-save --package-lock=false playwright-core@1.56.1
npx playwright-core install chromium
node --test browser-checks.cjs
```
