import type { GeoPoint } from "../demo_events.js";
import { straightLineDistance } from "./road_routes.js";

// Places on roads the demo knows: the taxis' starts (on the road nearest, scaled_fleet.ts) and the
// roads their routes took. Kept one per cell of a grid of about CELL_METERS, so the crowd can tell
// whether a point lies near a road without asking the route service (crowd.ts).
// Used by: crowd.ts

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Constants
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

const E7 = 10_000_000;
// Meters per degree of latitude (WGS 84, rounded)
const METERS_PER_DEGREE = 111_320;
// A cell's side: one road place per cell, so a known road lies at most about this far from one
const CELL_METERS = 100;
const CELL_E7 = (CELL_METERS / METERS_PER_DEGREE) * E7;
// Cells kept at most: about 10,000 km of roads
const MAX_CELLS = 100_000;

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Road cells
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

export class RoadCells {
	private readonly cells = new Map<string, GeoPoint>();

	// Cells with a road place
	get size(): number {
		return this.cells.size;
	}

	// Places on a road; the first in each cell is kept
	note(points: readonly GeoPoint[]): void {
		for (const point of points) {
			if (this.cells.size >= MAX_CELLS) {
				return;
			}
			const key = keyOf(
				rowOf(point.latE7),
				columnOf(point, rowOf(point.latE7)),
			);
			if (!this.cells.has(key)) {
				this.cells.set(key, { latE7: point.latE7, lonE7: point.lonE7 });
			}
		}
	}

	// Whether a known road place lies within meters of the point
	near(point: GeoPoint, meters: number): boolean {
		const reach = Math.ceil(meters / CELL_METERS) + 1;
		const row = rowOf(point.latE7);
		for (let rowNear = row - reach; rowNear <= row + reach; rowNear++) {
			// A row's cells are as wide as its latitude makes them: look up the point's column there
			const column = columnOf(point, rowNear);
			for (
				let columnNear = column - reach;
				columnNear <= column + reach;
				columnNear++
			) {
				const place = this.cells.get(keyOf(rowNear, columnNear));
				if (
					place !== undefined &&
					straightLineDistance(place, point) <= meters
				) {
					return true;
				}
			}
		}
		return false;
	}
}

// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
// Helpers
// ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

function rowOf(latE7: number): number {
	return Math.floor(latE7 / CELL_E7);
}

// The column of a point in a row: cells as wide in meters as they are high, at the row's latitude
function columnOf(point: GeoPoint, row: number): number {
	const latitude = (((row + 0.5) * CELL_E7) / E7) * (Math.PI / 180);
	return Math.floor((point.lonE7 * Math.cos(latitude)) / CELL_E7);
}

function keyOf(row: number, column: number): string {
	return `${row}:${column}`;
}
