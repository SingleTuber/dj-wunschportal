export interface Limits {
  maxOpen: number;
  cooldownSeconds: number;
}

export const defaults: Readonly<Limits> = { maxOpen: 3, cooldownSeconds: 60 };
export const bounds = {
  maxOpen: { min: 1, max: 50 },
  cooldownSeconds: { min: 0, max: 3600 }
} as const;

export type Restriction = { full: true } | { waitSeconds: number };

export function parseLimits(form: URLSearchParams, source: "input" | "expected" = "input"): Limits | null {
  function parse(key: keyof Limits) {
    const expectedKey = key === "maxOpen" ? "expectedMaxOpen" : "expectedCooldownSeconds";
    const values = form.getAll(source === "expected" ? expectedKey : key);
    if (values.length !== 1 || !/^[0-9]{1,4}$/.test(values[0])) return null;
    const value = Number(values[0]);
    const { min, max } = bounds[key];
    return value >= min && value <= max ? value : null;
  }
  const maxOpen = parse("maxOpen");
  const cooldownSeconds = parse("cooldownSeconds");
  return maxOpen === null || cooldownSeconds === null ? null : { maxOpen, cooldownSeconds };
}
