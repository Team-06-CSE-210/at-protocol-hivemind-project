# View

The map of the taxi demo (D2, #21): zones, taxis, the rider's pickup and destination, the ride as the rider's app sees it, and every step on the protocol. It follows the event stream of the demo runner (`demo/autonomous_taxi/run_demo.ts`, D1) and sends nothing back.

Stack: Next.js (React) with Leaflet through `react-leaflet`. The page is rendered in the browser only; Next.js serves it and builds it, no server code of its own runs. The view is its own npm package with its own lockfile; Biome checks it from the repository root (`npm run check`).

| File | What it is |
| --- | --- |
| `app/layout.tsx`, `app/page.tsx` | The page frame and the only page |
| `app/globals.css` | All styles |
| `components/demo_view.tsx` | Follows the event stream and lays out the page: status line, map, sidebar |
| `components/demo_map.tsx` | The Leaflet map: zones (circle or polygon, public dashed, private dotted), taxis, pickup, destination, and the serving taxi's course (solid along the roads, dashed where straight) |
| `components/ride_panel.tsx` | The rider app: the ride's steps, ranked options in choose mode, the assigned taxi's latest progress; or why it did not request the ride (no road near a stop) |
| `components/protocol_steps.tsx` | The protocol steps, newest last: records and calls, timings (in grey) and anomalies (marked), from the coordinator's protocol log; the sidebar counts the anomalies above them |
| `library/demo_state.ts` | The map's state, built from the events by one reducer |
| `view_config.ts` | `ViewConfig`: event stream URL, kept steps, start view, map tiles, credit for the routes |

The event format is defined in `demo/autonomous_taxi/demo_events.ts` and documented in `demo/autonomous_taxi/_autonomous_taxi.md`. The view imports its types from there, so a change to the format fails the view's build (CI job "Build the view").

## Running it

1. In the repository root: `npm run demo` (starts the demo runner and waits for the map). Add `-- --network local` or `-- --network deploy/hivemind.json` to run it on a PDS; the map is the same (`demo/autonomous_taxi/_autonomous_taxi.md`).
2. Here: `npm ci` (installs exactly what `package-lock.json` pins, as CI does; `npm install` may rewrite the lockfile), then `npm run dev`, and open http://localhost:3000. The ride starts when the page connects.

| Command (in `view/`) | What it does |
| --- | --- |
| `npm run dev` | Development server with reload on http://localhost:3000 |
| `npm run build`, `npm start` | Production build, and serving it |
| `npm run typecheck` | Generates Next.js's route types, then type-checks |

`NEXT_PUBLIC_DEMO_EVENTS_URL` points the map at another event stream (default `http://localhost:8787/events`, from `DemoConfig`). The base map uses OpenStreetMap's tiles, so the browser needs internet access; the demo itself runs offline in memory (its taxis then drive in straight lines).

The taxis' routes come from the demo runner, which asks a route service for them (`demo/autonomous_taxi/_autonomous_taxi.md`, Along the roads). The map only draws the course it receives and cuts off what the taxi has driven; while that course follows the roads, the map credits the service (`routeAttribution`).
