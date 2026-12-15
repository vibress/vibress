/**
 * Parse and clamp a numeric pagination query parameter.
 * Falls back to `defaultValue` when the input is missing, empty, or non-numeric (`NaN`),
 * and clamps valid integers to `[min, max]` (when `max` is provided).
 */
export function parsePaginationParam(
  raw: string | number | undefined | null,
  defaultValue: number,
  min: number,
  max?: number,
): number {
  if (raw === undefined || raw === null) {
    return defaultValue;
  }
  const parsed =
    typeof raw === "number"
      ? Math.trunc(raw)
      : raw.trim() === ""
        ? NaN
        : parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return defaultValue;
  }
  const clampedMin = Math.max(parsed, min);
  return max !== undefined ? Math.min(clampedMin, max) : clampedMin;
}
