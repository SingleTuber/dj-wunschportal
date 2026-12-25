// Never transmit the browser bearer value over IPC. The event is public metadata,
// but the paired hash is sensitive and remains inside the scoped application path.
export type GuestOwner = Readonly<{ hash: string; eventId: string }>;
export function isEventId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}
export function isGuestHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
export function isGuestOwner(value: unknown): value is GuestOwner {
  if (!value || typeof value !== "object") return false;
  const owner = value as Partial<GuestOwner>;
  return isGuestHash(owner.hash) && isEventId(owner.eventId);
}
