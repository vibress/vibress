/**
 * Parse and clamp a numeric pagination query parameter.
 * Falls back to `defaultValue` when the input is missing, empty, or not a
 * plain integer (`NaN`, partially-numeric strings such as `"20oops"` or
 * `"20.5"`), and clamps valid integers to `[min, max]` (when `max` is provided).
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
      : /^[+-]?\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed)) {
    return defaultValue;
  }
  const clampedMin = Math.max(parsed, min);
  return max !== undefined ? Math.min(clampedMin, max) : clampedMin;
}
