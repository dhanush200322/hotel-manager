/**
 * Utilities for parsing, formatting, and comparing hotel simulation timestamps.
 */

/**
 * Parse a hotel time string (e.g. "06:45", "2:20pm", "14:30:00", ISO datetime) into minutes since midnight.
 * Returns null if the input cannot be parsed as a valid time of day.
 */
export function parseHotelTimeToMinutes(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return ((Math.round(value) % 1440) + 1440) % 1440;
  }

  const raw = String(value).trim();
  if (!raw) return null;

  // Match "HH:MM", "H:MM", "HH:MM:SS", or "2:20pm" / "2:20 pm"
  const timeMatch = raw.match(/(?:^|\bT?)(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?\b/i);
  if (!timeMatch) return null;

  let hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  const meridiem = timeMatch[3] ? timeMatch[3].toLowerCase() : null;

  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes < 0 || minutes > 59) {
    return null;
  }

  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    if (meridiem === "am") {
      hours = hours === 12 ? 0 : hours;
    } else {
      hours = hours === 12 ? 12 : hours + 12;
    }
  } else if (hours < 0 || hours > 23) {
    return null;
  }

  return hours * 60 + minutes;
}

/**
 * Format minutes since midnight into "HH:MM" (wraps across 24h cleanly).
 */
export function formatMinutesToHotelTime(totalMinutes) {
  if (!Number.isFinite(totalMinutes)) return "unknown";
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(normalized / 60)).padStart(2, "0");
  const mm = String(normalized % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Compute non-negative elapsed hotel minutes from `fromMin` to `toMin`.
 * Handles midnight rollover conservatively when `toMin` wraps past 00:00.
 */
export function elapsedHotelMinutes(fromMin, toMin) {
  if (!Number.isFinite(fromMin) || !Number.isFinite(toMin)) return 0;
  if (toMin >= fromMin) return toMin - fromMin;
  // Assume midnight rollover only if jump backward exceeds 12 hours; otherwise clock jitter = 0
  if (fromMin - toMin > 720) {
    return toMin + 1440 - fromMin;
  }
  return 0;
}

/**
 * Compute signed difference (targetMin - currentMin) handling potential midnight wrap.
 */
export function minutesUntil(currentMin, targetMin) {
  if (!Number.isFinite(currentMin) || !Number.isFinite(targetMin)) return null;
  let diff = targetMin - currentMin;
  if (diff < -720) diff += 1440;
  return diff;
}
