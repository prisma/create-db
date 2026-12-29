/** Where each region is, to pick the one closest to a request. */
const REGION_COORDINATES: Record<string, { latitude: number; longitude: number }> = {
	'ap-southeast-1': { latitude: 1.3521, longitude: 103.8198 },
	'ap-northeast-1': { latitude: 35.6762, longitude: 139.6503 },
	'eu-central-1': { latitude: 50.1109, longitude: 8.6821 },
	'eu-west-3': { latitude: 48.8566, longitude: 2.3522 },
	'us-east-1': { latitude: 38.9072, longitude: -77.0369 },
	'us-west-1': { latitude: 37.7749, longitude: -122.4194 },
};

const EARTH_RADIUS_KM = 6371;

/** The great-circle distance between two points, by the haversine formula. */
function distanceKm(from: { latitude: number; longitude: number }, to: { latitude: number; longitude: number }): number {
	const radians = (degrees: number) => (degrees * Math.PI) / 180;
	const haversine =
		Math.sin(radians(to.latitude - from.latitude) / 2) ** 2 +
		Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(radians(to.longitude - from.longitude) / 2) ** 2;
	// Rounding can take it just above 1 for two points on opposite sides of the Earth.
	const a = Math.min(1, haversine);
	return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * The region closest to where Cloudflare places a request, or null when it
 * does not know the place. `latitude` and `longitude` are the strings of
 * `request.cf`.
 */
export function closestRegion(location: { latitude?: unknown; longitude?: unknown } | undefined): string | null {
	const latitude = Number.parseFloat(String(location?.latitude));
	const longitude = Number.parseFloat(String(location?.longitude));
	if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
		return null;
	}

	const here = { latitude, longitude };
	const [closest] = Object.entries(REGION_COORDINATES)
		.map(([region, there]) => ({ region, distance: distanceKm(here, there) }))
		.sort((a, b) => a.distance - b.distance);
	return closest?.region ?? null;
}
