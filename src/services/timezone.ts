/**
 * Time zone handling for iCalendar date-time values.
 *
 * CalDAV servers deliver date-times in three forms (RFC 5545 §3.3.5):
 * - UTC:      "20250210T090000Z"
 * - Zoned:    DTSTART;TZID=Europe/Berlin:20250210T100000
 * - Floating: "20250210T100000" (no zone; interpreted as local wall-clock time)
 *
 * All of them are converted to the *display time zone* (by default the
 * system time zone), so that the schedule shows every event at the local
 * wall-clock time it actually takes place. Conversion relies on the
 * built-in Intl API, which knows the IANA time zone database including
 * daylight saving transitions.
 */

/** Wall-clock date-time fields (month is 1-based). */
export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

// ─── Display time zone ───────────────────────────────────────────────────────

let displayTimeZoneOverride: string | null = null;

/** Returns the IANA name of the system time zone (falls back to "UTC"). */
function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Returns the time zone in which events are displayed. */
export function getDisplayTimeZone(): string {
  return displayTimeZoneOverride ?? systemTimeZone();
}

/**
 * Overrides the display time zone (IANA name). Pass null to go back to the
 * system time zone. Mainly used by tests.
 */
export function setDisplayTimeZone(timeZone: string | null): void {
  if (timeZone !== null && !isValidIanaTimeZone(timeZone)) {
    throw new Error(`Unknown time zone: ${timeZone}`);
  }
  displayTimeZoneOverride = timeZone;
}

// ─── Conversion ──────────────────────────────────────────────────────────────

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Converts a UTC instant (ms since epoch) to wall-clock fields in a time zone. */
export function utcToWallClock(utcMs: number, timeZone: string): WallClock {
  const parts: Record<string, number> = {};
  for (const p of getFormatter(timeZone).formatToParts(new Date(utcMs))) {
    if (p.type !== "literal") parts[p.type] = parseInt(p.value, 10);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    // Some engines render midnight as "24" despite hourCycle h23
    hour: parts.hour % 24,
    minute: parts.minute,
    second: parts.second,
  };
}

function wallClockAsUtcMs(wc: WallClock): number {
  return Date.UTC(wc.year, wc.month - 1, wc.day, wc.hour, wc.minute, wc.second);
}

/** Offset of the time zone from UTC (in ms) at the given UTC instant. */
function offsetAt(utcMs: number, timeZone: string): number {
  // Drop sub-second precision so the round trip is exact
  const whole = Math.floor(utcMs / 1000) * 1000;
  return wallClockAsUtcMs(utcToWallClock(whole, timeZone)) - whole;
}

/**
 * Converts wall-clock fields in a time zone to a UTC instant (ms since epoch).
 *
 * Non-existent local times (in the gap of a spring-forward transition) are
 * shifted forward by the gap length; ambiguous times (fall-back overlap)
 * resolve to the earlier instant, as RFC 5545 §3.3.5 prescribes.
 */
export function wallClockToUtc(wc: WallClock, timeZone: string): number {
  const asUtc = wallClockAsUtcMs(wc);
  // Probe the offsets slightly before and after the instant in question and
  // pick the one that maps back onto the requested wall-clock time.
  const offsetBefore = offsetAt(asUtc - 86400000, timeZone);
  const offsetAfter = offsetAt(asUtc + 86400000, timeZone);
  const candidates = [asUtc - offsetBefore, asUtc - offsetAfter].sort((a, b) => a - b);
  for (const candidate of candidates) {
    if (asUtc - offsetAt(candidate, timeZone) === candidate) {
      return candidate; // earliest matching instant
    }
  }
  // Gap: the wall-clock time does not exist. Interpret it with the offset
  // valid before the transition, which moves it forward by the gap length.
  return asUtc - offsetBefore;
}

// ─── iCal value helpers ──────────────────────────────────────────────────────

/** Parses "YYYYMMDDTHHmmss[Z]" into wall-clock fields, or null. */
export function parseICalDateTimeFields(value: string): WallClock | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?Z?$/.exec(value.trim());
  if (!m) return null;
  return {
    year: parseInt(m[1], 10),
    month: parseInt(m[2], 10),
    day: parseInt(m[3], 10),
    hour: parseInt(m[4], 10),
    minute: parseInt(m[5], 10),
    second: m[6] ? parseInt(m[6], 10) : 0,
  };
}

/** Formats wall-clock fields as a floating iCal date-time "YYYYMMDDTHHmmss". */
export function formatICalDateTimeFields(wc: WallClock): string {
  const p = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${p(wc.year, 4)}${p(wc.month)}${p(wc.day)}T${p(wc.hour)}${p(wc.minute)}${p(wc.second)}`;
}

/**
 * Converts an iCal date-time value to a UTC instant (ms since epoch).
 *
 * @param value    e.g. "20250210T100000" or "20250210T090000Z"
 * @param timeZone IANA zone of the value; ignored for UTC ("Z") values.
 *                 Null means floating time, interpreted in the display zone.
 * @returns null for date-only or unparseable values
 */
export function icalDateTimeToUtc(value: string, timeZone: string | null): number | null {
  const wc = parseICalDateTimeFields(value);
  if (wc === null) return null;
  if (value.trim().endsWith("Z")) return wallClockAsUtcMs(wc);
  return wallClockToUtc(wc, timeZone ?? getDisplayTimeZone());
}

/**
 * Converts a UTC instant to a floating iCal date-time string
 * "YYYYMMDDTHHmmss" in the given time zone (default: display time zone).
 */
export function utcToICalDateTime(utcMs: number, timeZone: string = getDisplayTimeZone()): string {
  return formatICalDateTimeFields(utcToWallClock(utcMs, timeZone));
}

/** Formats a UTC instant as "YYYYMMDDTHHmmssZ". */
export function utcToICalUtcString(utcMs: number): string {
  return formatICalDateTimeFields(utcToWallClock(utcMs, "UTC")) + "Z";
}

// ─── TZID resolution ─────────────────────────────────────────────────────────

const validityCache = new Map<string, boolean>();

/** Whether the given name is a time zone known to the Intl API. */
export function isValidIanaTimeZone(name: string): boolean {
  let valid = validityCache.get(name);
  if (valid === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: name });
      valid = true;
    } catch {
      valid = false;
    }
    validityCache.set(name, valid);
  }
  return valid;
}

/**
 * Windows time zone names (as used by Outlook / Exchange) mapped to IANA
 * names, based on the CLDR windowsZones table (territory "001").
 */
const WINDOWS_TIME_ZONES: Record<string, string> = {
  "Dateline Standard Time": "Etc/GMT+12",
  "UTC-11": "Etc/GMT+11",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Alaskan Standard Time": "America/Anchorage",
  "Pacific Standard Time": "America/Los_Angeles",
  "Pacific Standard Time (Mexico)": "America/Tijuana",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time": "America/Denver",
  "Central America Standard Time": "America/Guatemala",
  "Central Standard Time": "America/Chicago",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Canada Central Standard Time": "America/Regina",
  "SA Pacific Standard Time": "America/Bogota",
  "Eastern Standard Time": "America/New_York",
  "US Eastern Standard Time": "America/Indianapolis",
  "Atlantic Standard Time": "America/Halifax",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "Newfoundland Standard Time": "America/St_Johns",
  "E. South America Standard Time": "America/Sao_Paulo",
  "Argentina Standard Time": "America/Buenos_Aires",
  "Greenland Standard Time": "America/Godthab",
  "UTC-02": "Etc/GMT+2",
  "Azores Standard Time": "Atlantic/Azores",
  "Cape Verde Standard Time": "Atlantic/Cape_Verde",
  "UTC": "Etc/UTC",
  "Coordinated Universal Time": "Etc/UTC",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "Morocco Standard Time": "Africa/Casablanca",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Central European Standard Time": "Europe/Warsaw",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "GTB Standard Time": "Europe/Bucharest",
  "E. Europe Standard Time": "Europe/Chisinau",
  "FLE Standard Time": "Europe/Kiev",
  "Egypt Standard Time": "Africa/Cairo",
  "Israel Standard Time": "Asia/Jerusalem",
  "South Africa Standard Time": "Africa/Johannesburg",
  "Turkey Standard Time": "Europe/Istanbul",
  "Russian Standard Time": "Europe/Moscow",
  "Arab Standard Time": "Asia/Riyadh",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Iran Standard Time": "Asia/Tehran",
  "Arabian Standard Time": "Asia/Dubai",
  "Afghanistan Standard Time": "Asia/Kabul",
  "Pakistan Standard Time": "Asia/Karachi",
  "West Asia Standard Time": "Asia/Tashkent",
  "India Standard Time": "Asia/Calcutta",
  "Nepal Standard Time": "Asia/Katmandu",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "SE Asia Standard Time": "Asia/Bangkok",
  "China Standard Time": "Asia/Shanghai",
  "Singapore Standard Time": "Asia/Singapore",
  "Taipei Standard Time": "Asia/Taipei",
  "W. Australia Standard Time": "Australia/Perth",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "AUS Central Standard Time": "Australia/Darwin",
  "E. Australia Standard Time": "Australia/Brisbane",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "Tasmania Standard Time": "Australia/Hobart",
  "New Zealand Standard Time": "Pacific/Auckland",
};

/**
 * Outlook sometimes uses display names such as
 * "(UTC+01:00) Amsterdam, Berlin, Bern, Rom, Stockholm, Wien" as TZID.
 * Map well-known city names occurring in those labels to IANA zones.
 */
const DISPLAY_NAME_CITIES: [RegExp, string][] = [
  [/Amsterdam|Berlin|Bern\b|Rom\b|Rome|Stockholm|Wien|Vienna/i, "Europe/Berlin"],
  [/Brüssel|Brussels|Kopenhagen|Copenhagen|Madrid|Paris/i, "Europe/Paris"],
  [/Belgrad|Belgrade|Bratislava|Budapest|Ljubljana|Prag|Prague/i, "Europe/Budapest"],
  [/Sarajevo|Skopje|Warschau|Warsaw|Zagreb/i, "Europe/Warsaw"],
  [/Dublin|Edinburgh|Lissabon|Lisbon|London/i, "Europe/London"],
  [/Athen|Bukarest|Bucharest/i, "Europe/Bucharest"],
  [/Helsinki|Kiew|Kyiv|Kiev|Riga|Sofia|Tallinn|Vilnius/i, "Europe/Kiev"],
  [/Moskau|Moscow/i, "Europe/Moscow"],
  [/Istanbul/i, "Europe/Istanbul"],
];

/**
 * Resolves an iCalendar TZID to an IANA time zone name the Intl API knows.
 *
 * Handles, in this order:
 * 1. plain IANA names ("Europe/Berlin")
 * 2. vendor-prefixed IANA names ("/mozilla.org/20050126_1/Europe/Berlin",
 *    "/freeassociation.sourceforge.net/Tzfile/Europe/Berlin")
 * 3. Windows time zone names ("W. Europe Standard Time")
 * 4. Outlook display names ("(UTC+01:00) Amsterdam, Berlin, ...")
 * 5. an X-LIC-LOCATION hint taken from the matching VTIMEZONE component
 *
 * @returns the IANA name, or null if the TZID cannot be resolved (the value
 *          is then treated as floating time).
 */
export function resolveTimeZoneId(tzid: string, xLicLocation?: string | null): string | null {
  const id = tzid.trim().replace(/^"(.*)"$/, "$1");
  if (id === "") return null;
  if (/^(Z|UTC|GMT|Etc\/UTC|Etc\/GMT)$/i.test(id)) return "UTC";

  if (id.includes("/") && isValidIanaTimeZone(id)) return id;

  // Vendor prefixes: try successively shorter suffixes with at least one "/"
  const segments = id.split("/").filter((s) => s !== "");
  for (let i = 1; i < segments.length - 1; i++) {
    const candidate = segments.slice(i).join("/");
    if (isValidIanaTimeZone(candidate)) return candidate;
  }

  const windows = WINDOWS_TIME_ZONES[id];
  if (windows && isValidIanaTimeZone(windows)) return windows;

  for (const [pattern, zone] of DISPLAY_NAME_CITIES) {
    if (pattern.test(id) && isValidIanaTimeZone(zone)) return zone;
  }

  if (xLicLocation) {
    const loc = xLicLocation.trim();
    if (isValidIanaTimeZone(loc)) return loc;
  }

  // Single-segment names Intl accepts (e.g. "CET", "EST5EDT")
  if (isValidIanaTimeZone(id)) return id;

  console.warn("Unknown TZID, treating as local time:", tzid);
  return null;
}
