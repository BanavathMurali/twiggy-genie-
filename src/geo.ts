/** Approximate coordinates. The first entry of each city is the default delivery point. */
export const AREAS: Record<string, Record<string, [number, number]>> = {
  Hyderabad: {
    "City centre": [17.385, 78.4867], "Banjara Hills": [17.4156, 78.4347], Begumpet: [17.4447, 78.4664],
    Secunderabad: [17.4399, 78.4983], Charminar: [17.3616, 78.4747], "HITEC City": [17.4435, 78.3772],
    Gachibowli: [17.4401, 78.3489], Kukatpally: [17.4948, 78.3996], "LB Nagar": [17.3457, 78.5522],
  },
  Bengaluru: { "City centre": [12.9716, 77.5946] },
  Mumbai: { "City centre": [19.076, 72.8777] },
  Delhi: { "City centre": [28.6139, 77.209] },
  Chennai: { "City centre": [13.0827, 80.2707] },
  Pune: { "City centre": [18.5204, 73.8567] },
};
export const CITIES = Object.keys(AREAS);
export const HOME_CITY = "Hyderabad";

const ALIASES: Record<string, string> = { bangalore: "Bengaluru", bombay: "Mumbai", "new delhi": "Delhi", madras: "Chennai", poona: "Pune" };
export function resolveCity(input: string): string | undefined {
  const c = input.trim().toLowerCase();
  return ALIASES[c] ?? CITIES.find((x) => x.toLowerCase() === c);
}

export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(bLat - aLat) / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(r(bLng - aLng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
