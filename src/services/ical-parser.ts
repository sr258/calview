/**
 * iCalendar text parser — regex-based, ported directly from CalDavClient.java.
 *
 * Parses raw iCalendar (RFC 5545) text into CalDavEvent records.
 * Uses the same regex approach as the Java code rather than a library.
 *
 * Ported from: CalDavClient.java lines 420-661
 */

import type { CalDavEvent, EventClassification, FreeBusyType } from "../model/types.js";
import { addDays, DAY_END } from "../model/schedule.js";
import {
  getDisplayTimeZone,
  icalDateTimeToUtc,
  resolveTimeZoneId,
  utcToICalDateTime,
} from "./timezone.js";

// ─── iCalendar property patterns ─────────────────────────────────────────────
// Ported from CalDavClient.java lines 421-426

const SUMMARY_PATTERN = /^SUMMARY[;:](.*)/m;
const DURATION_PATTERN = /^DURATION[;:](.*)/m;
const CLASS_PATTERN = /^CLASS[;:](.*)/m;
const STATUS_PATTERN = /^STATUS[;:](.*)/m;
const TRANSP_PATTERN = /^TRANSP[;:](.*)/m;
// Outlook/Exchange's own busy status ("Anzeigen als"), which is more specific
// than the standard properties (e.g. it distinguishes "Abwesend" / OOF).
const MS_BUSYSTATUS_PATTERN = /^X-MICROSOFT-CDO-BUSYSTATUS[;:](.*)/m;
const RRULE_PATTERN = /^RRULE[;:](.*)/m;
const UID_PATTERN = /^UID[;:](.*)/m;
// EXDATE keeps its parameters (e.g. TZID=...) for time zone conversion.
const EXDATE_LINE_PATTERN = /^EXDATE([;:].*)$/gm;
// VTIMEZONE components may carry the IANA name as X-LIC-LOCATION.
const VTIMEZONE_PATTERN = /BEGIN:VTIMEZONE([\s\S]*?)END:VTIMEZONE/g;
const FREEBUSY_PATTERN = /^FREEBUSY[;:](.*)/gm;
const LOCATION_PATTERN = /^LOCATION[;:](.*)/m;
const DESCRIPTION_PATTERN = /^DESCRIPTION[;:](.*)/m;
// ORGANIZER/ATTENDEE keep their parameters (e.g. CN=...) separate from the
// value, since the display name (CN) is more useful to show than the raw
// mailto: URI. The params/value split happens in code (see
// splitPropertyParamsAndValue) rather than in the regex itself, since a
// quoted parameter value (e.g. CN="Doe, John: Head of IT") may legally
// contain a colon, which would otherwise be mistaken for the param/value
// separator.
const ORGANIZER_LINE_PATTERN = /^ORGANIZER(.*)$/m;
const ATTENDEE_LINE_PATTERN = /^ATTENDEE(.*)$/gm;

// ─── Public API ──────────────────────────────────────────────────────────────

/** A date/date-time property value together with its resolved time zone. */
interface DateTimeProp {
  /** raw value, e.g. "20250210T100000", "20250210T090000Z" or "20250210" */
  value: string;
  /** resolved IANA zone from the TZID parameter; null for UTC/floating/date values */
  tz: string | null;
}

/**
 * Parses raw iCalendar text data into CalDavEvent records.
 *
 * All date-time values are converted to the display time zone (see
 * timezone.ts): UTC values ("...Z") and values with a TZID parameter are
 * shifted accordingly, floating values and all-day dates are kept as-is.
 *
 * When rangeStart/rangeEnd are provided, recurring events (with RRULE)
 * are expanded client-side within that range, with EXDATE dates excluded.
 * Expansion happens in the event's own time zone, so a weekly meeting at
 * 10:00 Europe/Berlin stays at 10:00 across daylight saving changes, while
 * a weekly meeting at 09:00 UTC moves in local time. This ensures deleted
 * occurrences are never displayed, regardless of server-side expand support.
 *
 * Each event's free/busy type is derived from STATUS, TRANSP and Outlook's
 * X-MICROSOFT-CDO-BUSYSTATUS (see `deriveFreeBusyType`). Cancelled events
 * (STATUS:CANCELLED) are kept and flagged as `cancelled`, so a cancelled
 * occurrence of a recurring series still replaces the regular occurrence.
 *
 * @param maskPrivate when true, PRIVATE/CONFIDENTIAL events are returned
 *                    without any details (accessible: false), as Outlook does
 *                    for other people's private appointments
 *
 * Ported from: CalDavClient.java parseICalendarData() lines 436-492
 */
export function parseICalendarData(
  icalData: string,
  accessible: boolean,
  rangeStart?: string,
  rangeEnd?: string,
  maskPrivate = false
): CalDavEvent[] {
  // Unfold lines: iCal spec says lines can be folded with CRLF + whitespace
  const unfolded = icalData.replace(/\r?\n[ \t]/g, "");
  const resolveTz = createTimeZoneResolver(unfolded);

  // Collect all EXDATE values (deleted occurrences of recurring events),
  // keyed by their UTC instant (see instantKey()).
  const exdates = new Set<string>();
  EXDATE_LINE_PATTERN.lastIndex = 0;
  let exdateMatch: RegExpExecArray | null;
  while ((exdateMatch = EXDATE_LINE_PATTERN.exec(unfolded)) !== null) {
    const { params, value } = splitPropertyLine(exdateMatch[1]);
    const tz = resolveTz(getICalParam(params, "TZID"));
    for (const dateStr of value.split(",")) {
      const trimmed = dateStr.trim();
      if (trimmed.length >= 8) {
        exdates.add(instantKey(trimmed, tz));
        // Also add date-only key to handle timezone offset mismatches
        // (e.g. DTSTART in local time vs EXDATE without TZID)
        if (trimmed.length > 8) {
          exdates.add(trimmed.substring(0, 8));
        }
      }
    }
  }

  // Parse all VEVENT blocks into classified entries
  interface VEventEntry {
    block: string;
    summary: string | null;
    dtstart: DateTimeProp;
    dtend: DateTimeProp | null;
    duration: string | null;
    meta: EventMeta;
    accessible: boolean;
    rrule: string | null;
    recurrenceId: DateTimeProp | null;
    location: string | null;
    description: string | null;
    organizer: string | null;
    attendees: string[];
    uid: string | null;
  }

  const masters: VEventEntry[] = [];
  const overrides: VEventEntry[] = [];
  const singles: VEventEntry[] = [];

  let veventStart = 0;
  while ((veventStart = unfolded.indexOf("BEGIN:VEVENT", veventStart)) !== -1) {
    const veventEnd = unfolded.indexOf("END:VEVENT", veventStart);
    if (veventEnd === -1) break;

    const veventBlock = unfolded.substring(veventStart, veventEnd);

    const dtstart = extractDateTimeProperty(veventBlock, "DTSTART", resolveTz);
    if (dtstart === null) {
      veventStart = veventEnd + 1;
      continue;
    }

    const meta = extractEventMeta(veventBlock);
    const entryAccessible = accessible && !(maskPrivate && meta.classification !== "PUBLIC");

    const entry: VEventEntry = {
      block: veventBlock,
      summary: extractICalProperty(veventBlock, SUMMARY_PATTERN),
      dtstart,
      dtend: extractDateTimeProperty(veventBlock, "DTEND", resolveTz),
      duration: extractICalProperty(veventBlock, DURATION_PATTERN),
      meta,
      accessible: entryAccessible,
      rrule: extractICalProperty(veventBlock, RRULE_PATTERN),
      recurrenceId: extractDateTimeProperty(veventBlock, "RECURRENCE-ID", resolveTz),
      location: unescapeICalText(extractICalProperty(veventBlock, LOCATION_PATTERN)),
      description: unescapeICalText(extractICalProperty(veventBlock, DESCRIPTION_PATTERN)),
      organizer: extractOrganizer(veventBlock),
      attendees: extractAttendees(veventBlock),
      uid: extractICalProperty(veventBlock, UID_PATTERN),
    };

    if (entry.rrule !== null) {
      masters.push(entry);
    } else if (entry.recurrenceId !== null) {
      overrides.push(entry);
    } else {
      singles.push(entry);
    }

    veventStart = veventEnd + 1;
  }

  const events: CalDavEvent[] = [];

  // Build a map of override dates for quick lookup
  const overridesByDate = new Map<string, VEventEntry>();
  for (const ov of overrides) {
    const recId = ov.recurrenceId!;
    overridesByDate.set(instantKey(recId.value, recId.tz), ov);
    // Also key by date-only for all-day matching
    if (recId.value.length > 8) {
      overridesByDate.set(recId.value.substring(0, 8), ov);
    }
  }

  // Expand master VEVENTs (those with RRULE)
  for (const master of masters) {
    if (rangeStart && rangeEnd) {
      const isDateOnly = !master.dtstart.value.includes("T");

      if (isDateOnly) {
        // All-day events are not tied to a time zone. The master's day span
        // is carried over to every occurrence. Expand from `spanDays` before
        // the range start so occurrences that begin before the range but
        // still reach into it are not dropped.
        const masterStartDate = parseICalDate(master.dtstart.value);
        const spanDays = masterStartDate !== null
          ? daysBetweenISODates(
              masterStartDate,
              computeEndDate(master.dtstart.value, master.dtend?.value ?? null, master.duration, masterStartDate)
            )
          : 0;

        const occurrences = expandRRule(
          master.dtstart.value,
          master.rrule!,
          exdates,
          spanDays > 0 ? addDays(rangeStart, -spanDays) : rangeStart,
          rangeEnd
        );

        for (const occDtstart of occurrences) {
          if (overridesByDate.has(occDtstart)) continue;
          const date = parseICalDate(occDtstart);
          if (date === null) continue;
          const endDate = spanDays > 0 ? addDays(date, spanDays) : date;
          events.push(makeEvent(
            master.summary, date, endDate, null, null, master.meta, master.accessible,
            master.location, master.description, master.organizer, master.attendees, master.uid
          ));
        }
        continue;
      }

      // Timed events: expand in the event's own time zone, then convert each
      // occurrence (as an absolute instant) to the display time zone.
      const masterStartUtc = icalDateTimeToUtc(master.dtstart.value, master.dtstart.tz);
      if (masterStartUtc === null) continue;
      const masterEndUtc = resolveEndUtc(master.dtstart, masterStartUtc, master.dtend, master.duration);
      const durationMs = masterEndUtc !== null ? Math.max(0, masterEndUtc - masterStartUtc) : 0;

      // Widen the expansion window: one day for time zone offsets, plus the
      // event's length so occurrences starting before the range still count.
      const spanDays = Math.ceil(durationMs / 86400000);
      const occurrences = expandRRule(
        master.dtstart.value,
        master.rrule!,
        exdates,
        addDays(rangeStart, -(spanDays + 1)),
        addDays(rangeEnd, 1),
        master.dtstart.tz
      );

      for (const occDtstart of occurrences) {
        // Check if there's an override for this occurrence (it is added
        // below together with the other overrides)
        const override = overridesByDate.get(instantKey(occDtstart, master.dtstart.tz))
          ?? overridesByDate.get(occDtstart.substring(0, 8));
        if (override) continue;

        const occStartUtc = icalDateTimeToUtc(occDtstart, master.dtstart.tz);
        if (occStartUtc === null) continue;
        const start = utcToICalDateTime(occStartUtc);
        const end = masterEndUtc !== null ? utcToICalDateTime(occStartUtc + durationMs) : null;

        const date = parseICalDate(start);
        if (date === null) continue;
        const endDate = computeEndDate(start, end, null, date);

        // Drop occurrences that only fell into the widened window
        if (endDate < rangeStart || date >= rangeEnd) continue;

        events.push(makeEvent(
          master.summary, date, endDate, parseICalTime(start), end !== null ? parseICalTime(end) : null,
          master.meta, master.accessible,
          master.location, master.description, master.organizer, master.attendees, master.uid
        ));
      }
    } else {
      // No range provided — treat master as a single event (legacy/fallback)
      const ev = entryToEvent(master, exdates);
      if (ev) { events.push(ev); }
    }
  }

  // Add override VEVENTs (individual modified occurrences)
  for (const ov of overrides) {
    const ev = entryToEvent(ov, exdates);
    if (ev) { events.push(ev); }
  }

  // Add single VEVENTs (non-recurring events)
  for (const single of singles) {
    const ev = entryToEvent(single, exdates);
    if (ev) { events.push(ev); }
  }

  return events;
}

/**
 * Converts a parsed VEVENT entry to a CalDavEvent, filtering against EXDATE.
 * Date-time values are converted to the display time zone.
 */
function entryToEvent(
  entry: {
    summary: string | null; dtstart: DateTimeProp; dtend: DateTimeProp | null; duration: string | null;
    meta: EventMeta; accessible: boolean;
    location: string | null; description: string | null; organizer: string | null; attendees: string[]; uid: string | null;
  },
  exdates: Set<string>
): CalDavEvent | null {
  // Check EXDATE exclusion
  const rawStart = entry.dtstart.value;
  const dateOnly = rawStart.substring(0, 8);
  if (exdates.has(instantKey(rawStart, entry.dtstart.tz)) || exdates.has(dateOnly)) {
    return null;
  }
  // Check datetime EXDATE against date-only DTSTART
  if (rawStart.length <= 8) {
    for (const exdate of exdates) {
      if (exdate.startsWith(dateOnly)) return null;
    }
  }

    if (!rawStart.includes("T")) {
    // All-day event: dates are not converted
    const date = parseICalDate(rawStart);
    if (date === null) return null;
    const endDate = computeEndDate(rawStart, entry.dtend?.value ?? null, entry.duration, date);
    return makeEvent(
      entry.summary, date, endDate, null, null, entry.meta, entry.accessible,
      entry.location, entry.description, entry.organizer, entry.attendees, entry.uid
    );
  }

  const startUtc = icalDateTimeToUtc(rawStart, entry.dtstart.tz);
  if (startUtc === null) return null;
  const endUtc = resolveEndUtc(entry.dtstart, startUtc, entry.dtend, entry.duration);

  const start = utcToICalDateTime(startUtc);
  const end = endUtc !== null ? utcToICalDateTime(endUtc) : null;

  const date = parseICalDate(start);
  if (date === null) return null;
  const endDate = computeEndDate(start, end, null, date);

  return makeEvent(
    entry.summary, date, endDate, parseICalTime(start), end !== null ? parseICalTime(end) : null,
    entry.meta, entry.accessible,
    entry.location, entry.description, entry.organizer, entry.attendees, entry.uid
  );
}

/**
 * Computes the (exclusive) end instant of a timed event from DTEND or
 * DURATION. Returns null if the event has neither or they cannot be parsed.
 */
function resolveEndUtc(
  dtstart: DateTimeProp,
  startUtc: number,
  dtend: DateTimeProp | null,
  duration: string | null
): number | null {
  if (dtend !== null) {
    const endUtc = icalDateTimeToUtc(dtend.value, dtend.tz);
    if (endUtc !== null) return endUtc;
    // A date-only DTEND on a timed event: treat as midnight in the start's zone
    const endDate = parseICalDate(dtend.value);
    if (endDate !== null) {
      return icalDateTimeToUtc(formatICalDate(endDate) + "T000000" + (dtstart.value.endsWith("Z") ? "Z" : ""), dtstart.tz);
    }
    return null;
  }
  if (duration !== null) {
    const minutes = parseDurationMinutes(duration.trim());
    return minutes !== null ? startUtc + minutes * 60000 : null;
  }
  return null;
}

/**
 * Key identifying an occurrence instant for EXDATE / RECURRENCE-ID matching:
 * date-time values are normalized to their UTC wall-clock time
 * "YYYYMMDDTHHmmss" (without "Z"), date-only values stay "YYYYMMDD".
 */
function instantKey(value: string, tz: string | null): string {
  const trimmed = value.trim();
  if (!trimmed.includes("T")) return trimmed.substring(0, 8);
  const utc = icalDateTimeToUtc(trimmed, tz);
  return utc !== null ? utcToICalDateTime(utc, "UTC") : trimmed.replace("Z", "");
}

/**
 * Availability-related properties of an event, shared by all its occurrences.
 */
interface EventMeta {
  status: FreeBusyType;
  classification: EventClassification;
  cancelled: boolean;
}

/**
 * Extracts STATUS, TRANSP, X-MICROSOFT-CDO-BUSYSTATUS and CLASS from a
 * VEVENT block and condenses them into an `EventMeta`.
 */
function extractEventMeta(veventBlock: string): EventMeta {
  const upper = (pattern: RegExp): string | null => {
    const value = extractICalProperty(veventBlock, pattern);
    return value !== null ? value.trim().toUpperCase() : null;
  };
  const statusValue = upper(STATUS_PATTERN);
  const cancelled = statusValue === "CANCELLED";
  return {
    status: deriveFreeBusyType(statusValue, upper(TRANSP_PATTERN), upper(MS_BUSYSTATUS_PATTERN)),
    classification: normalizeClassification(upper(CLASS_PATTERN)),
    cancelled,
  };
}

/**
 * Derives the free/busy type of a VEVENT, following the mapping of
 * RFC 4791 section 7.10 (CANCELLED or TRANSPARENT -> not busy,
 * TENTATIVE -> BUSY-TENTATIVE, otherwise BUSY). Outlook's
 * X-MICROSOFT-CDO-BUSYSTATUS takes precedence when present, since it can
 * express "out of office" (OOF), which has no standard VEVENT equivalent.
 */
export function deriveFreeBusyType(
  status: string | null,
  transp: string | null,
  msBusyStatus: string | null
): FreeBusyType {
  if (status === "CANCELLED") return "FREE";
  switch (msBusyStatus) {
    case "FREE":
      return "FREE";
    case "TENTATIVE":
      return "BUSY-TENTATIVE";
    case "BUSY":
      return "BUSY";
    case "OOF":
      return "BUSY-UNAVAILABLE";
    // WORKINGELSEWHERE and unknown values fall through to the standard mapping
  }
  if (transp === "TRANSPARENT") return "FREE";
  if (status === "TENTATIVE") return "BUSY-TENTATIVE";
  return "BUSY";
}

/**
 * Normalizes a CLASS value. Per RFC 5545, unknown (x-name/iana) classes
 * must be treated as PRIVATE; a missing CLASS means PUBLIC.
 */
function normalizeClassification(classValue: string | null): EventClassification {
  if (classValue === null || classValue === "" || classValue === "PUBLIC") return "PUBLIC";
  if (classValue === "CONFIDENTIAL") return "CONFIDENTIAL";
  return "PRIVATE";
}

/**
 * Normalizes an FBTYPE parameter value. Per RFC 5545, unknown values must be
 * treated as BUSY.
 */
function normalizeFbType(fbType: string): FreeBusyType {
  switch (fbType) {
    case "FREE":
    case "BUSY-TENTATIVE":
    case "BUSY-UNAVAILABLE":
      return fbType;
    default:
      return "BUSY";
  }
}

/**
 * Computes the inclusive last day of an event's span as an ISO date string.
 *
 * Both DTEND and DURATION describe an *exclusive* end per RFC 5545, so the
 * last day actually occupied is one day earlier whenever the end falls on a
 * day boundary (a date-only DTEND, or a date-time DTEND at exactly midnight).
 * The result is never earlier than `startDate`, so degenerate events with
 * DTEND == DTSTART still occupy their start day.
 */
function computeEndDate(
  dtstart: string,
  dtend: string | null,
  duration: string | null,
  startDate: string
): string {
  const isDateOnly = !dtstart.includes("T");

  if (dtend !== null) {
    const endDateRaw = parseICalDate(dtend);
    if (endDateRaw === null) return startDate;

    // A date-only end, or a date-time end at exactly midnight, is the first
    // day *after* the event.
    const endsOnDayBoundary = isDateOnly || (parseICalTime(dtend) ?? "00:00") === "00:00";
    const inclusive = endsOnDayBoundary ? addDays(endDateRaw, -1) : endDateRaw;
    return inclusive < startDate ? startDate : inclusive;
  }

  if (duration !== null) {
    const durationMins = parseDurationMinutes(duration.trim());
    if (durationMins === null || durationMins <= 0) return startDate;

    const startMins = isDateOnly ? 0 : parseTimeToMinutes(parseICalTime(dtstart) ?? "00:00");
    // Exclusive end instant, expressed in minutes from midnight of the start day.
    const endMins = startMins + durationMins;
    // Subtract one minute so an end exactly on a day boundary stays on the
    // previous day.
    return addDays(startDate, Math.floor((endMins - 1) / MINUTES_PER_DAY));
  }

  return startDate;
}

/** Minutes in a day. */
const MINUTES_PER_DAY = 24 * 60;

/**
 * Parses an ISO 8601 / RFC 5545 duration ("P1D", "P2W", "PT1H30M", "P1DT2H")
 * into total minutes. Returns null if the duration cannot be parsed.
 */
export function parseDurationMinutes(duration: string): number | null {
  const match =
    /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
      duration
    );
  // A match with no numeric component at all ("P", "PT", "-P") is degenerate:
  // the regex accepts it, but it carries no duration.
  if (!match || match.slice(2).every((group) => group === undefined)) {
    console.warn("Failed to parse duration:", duration);
    return null;
  }

  const [, sign, weeks, days, hours, minutes, seconds] = match;
  const num = (v: string | undefined): number => (v ? parseInt(v, 10) : 0);
  const total =
    num(weeks) * 7 * MINUTES_PER_DAY +
    num(days) * MINUTES_PER_DAY +
    num(hours) * 60 +
    num(minutes) +
    Math.floor(num(seconds) / 60);

  return sign === "-" ? -total : total;
}

/**
 * Returns the number of days between two ISO date strings "YYYY-MM-DD" (b - a).
 */
function daysBetweenISODates(a: string, b: string): number {
  const da = new Date(a + "T00:00:00Z").getTime();
  const db = new Date(b + "T00:00:00Z").getTime();
  return Math.round((db - da) / 86400000);
}

/**
 * Creates a CalDavEvent record.
 */
function makeEvent(
  summary: string | null,
  date: string,
  endDate: string,
  startTime: string | null,
  endTime: string | null,
  meta: EventMeta,
  accessible: boolean,
  location: string | null = null,
  description: string | null = null,
  organizer: string | null = null,
  attendees: string[] = [],
  uid: string | null = null
): CalDavEvent {
  // An end time of exactly midnight belongs to the *end* of `endDate`, not its
  // start: computeEndDate() has already rolled the day back for such ends, so
  // the fragment on `endDate` runs to the last representable minute of the day.
  // Left as-is it would compare as "00:00", making the event overlap no slot.
  const end = startTime !== null && endTime === "00:00" ? DAY_END : endTime;
  const { status, classification, cancelled } = meta;

  if (accessible) {
    return {
      summary: summary !== null ? summary.trim() : "(Kein Titel)",
      date, endDate, startTime, endTime: end, status, classification, cancelled, accessible: true,
      location, description, organizer, attendees, uid,
    };
  }
  return {
    summary: null,
    date, endDate, startTime, endTime: end, status, classification, cancelled, accessible: false,
  };
}

// ─── RRULE Expansion ─────────────────────────────────────────────────────────

/**
 * Parsed representation of an RRULE.
 */
interface RRule {
  freq: string;
  interval: number;
  count: number | null;
  until: string | null;
  byDay: string[] | null;
  byMonthDay: number[] | null;
}

/**
 * Parses an RRULE value string into a structured object.
 * Example: "FREQ=WEEKLY;INTERVAL=2;COUNT=10;BYDAY=MO,WE,FR"
 */
function parseRRuleString(rruleStr: string): RRule {
  const parts: Record<string, string> = {};
  for (const part of rruleStr.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx >= 0) {
      parts[part.substring(0, eqIdx)] = part.substring(eqIdx + 1);
    }
  }

  return {
    freq: parts["FREQ"] || "DAILY",
    interval: parts["INTERVAL"] ? parseInt(parts["INTERVAL"], 10) : 1,
    count: parts["COUNT"] ? parseInt(parts["COUNT"], 10) : null,
    until: parts["UNTIL"] || null,
    byDay: parts["BYDAY"] ? parts["BYDAY"].split(",") : null,
    byMonthDay: parts["BYMONTHDAY"]
      ? parts["BYMONTHDAY"].split(",").map((d) => parseInt(d, 10))
      : null,
  };
}

/** Maps iCal day abbreviations to JS Date.getUTCDay() values. */
const DAY_MAP: Record<string, number> = {
  SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6,
};

/**
 * Expands an RRULE into occurrence DTSTART strings within [rangeStart, rangeEnd).
 *
 * @param masterDtstart  the master event's DTSTART (e.g. "20250210T100000Z" or "20250210")
 * @param rruleStr       the raw RRULE string (e.g. "FREQ=WEEKLY;COUNT=10")
 * @param exdates        set of normalized EXDATE strings to exclude
 * @param rangeStart     week start as "YYYY-MM-DD"
 * @param rangeEnd       week end as "YYYY-MM-DD"
 * @param timeZone       resolved IANA zone of the master DTSTART (null for UTC
 *                       or floating values); used for EXDATE/UNTIL matching
 * @returns array of DTSTART strings for valid occurrences in the range
 */
export function expandRRule(
  masterDtstart: string,
  rruleStr: string,
  exdates: Set<string>,
  rangeStart: string,
  rangeEnd: string,
  timeZone: string | null = null
): string[] {
  const rrule = parseRRuleString(rruleStr);
  const results: string[] = [];

  // Parse master DTSTART into a Date for arithmetic. The Date's UTC fields
  // hold the wall-clock time in the event's own zone, so day/week/month
  // steps keep the local time of day across daylight saving changes.
  const isDateOnly = !masterDtstart.includes("T");
  const isUtc = masterDtstart.trim().endsWith("Z");
  const masterDate = icalToDate(masterDtstart);
  if (masterDate === null) return results;

  const rangeStartDate = new Date(rangeStart + "T00:00:00Z");
  const rangeEndDate = new Date(rangeEnd + "T00:00:00Z");

  // Parse UNTIL if present. For zoned or floating start times UNTIL is
  // usually given in UTC and must be converted to the event's wall clock.
  let untilDate: Date | null = null;
  if (rrule.until !== null) {
    const untilUtc = !isDateOnly && !isUtc && rrule.until.trim().endsWith("Z")
      ? icalDateTimeToUtc(rrule.until, null)
      : null;
    untilDate = untilUtc !== null
      ? icalToDate(utcToICalDateTime(untilUtc, timeZone ?? getDisplayTimeZone()))
      : icalToDate(rrule.until);
  }

  /** Whether an occurrence is excluded by an EXDATE. */
  const isExcluded = (dtstr: string): boolean =>
    exdates.has(instantKey(dtstr, timeZone)) || exdates.has(dtstr.substring(0, 8));

  // For WEEKLY with BYDAY, we need to know which days to generate
  const byDayNums: number[] | null = rrule.byDay
    ? rrule.byDay.map((d) => {
        // Strip ordinal prefix like "2MO" → "MO"
        const dayAbbr = d.replace(/^-?\d+/, "");
        return DAY_MAP[dayAbbr] ?? -1;
      }).filter((n) => n >= 0)
    : null;

  // Generate occurrences
  let count = 0;
  const MAX_ITERATIONS = 5000; // safety limit
  let iterations = 0;

  // Start from the master's date
  const current = new Date(masterDate);

  while (iterations < MAX_ITERATIONS) {
    iterations++;

    // Check termination conditions
    if (rrule.count !== null && count >= rrule.count) break;
    if (untilDate !== null && current > untilDate) break;
    if (current >= rangeEndDate && count > 0) break;

    if (rrule.freq === "WEEKLY" && byDayNums !== null && byDayNums.length > 0) {
      // For WEEKLY with BYDAY: iterate each specified day in this week
      // Find the Monday of the current week
      const weekMonday = new Date(current);
      const dow = weekMonday.getUTCDay();
      const mondayOffset = dow === 0 ? -6 : 1 - dow;
      weekMonday.setUTCDate(weekMonday.getUTCDate() + mondayOffset);

      for (const dayNum of byDayNums) {
        if (rrule.count !== null && count >= rrule.count) break;

        const occDate = new Date(weekMonday);
        // Offset from Monday: SU=0→6, MO=1→0, TU=2→1, etc.
        const offset = dayNum === 0 ? 6 : dayNum - 1;
        occDate.setUTCDate(weekMonday.getUTCDate() + offset);
        // Copy time from master
        occDate.setUTCHours(masterDate.getUTCHours(), masterDate.getUTCMinutes(), masterDate.getUTCSeconds());

        // Only count occurrences that are on or after the master start
        if (occDate < masterDate) {
          continue;
        }

        count++;

        if (rrule.count !== null && count > rrule.count) break;
        if (untilDate !== null && occDate > untilDate) break;

        if (occDate >= rangeStartDate && occDate < rangeEndDate) {
          const dtstr = dateToICal(occDate, isDateOnly, isUtc);
          if (!isExcluded(dtstr)) {
            results.push(dtstr);
          }
        }
      }

      // Advance to next week (respecting INTERVAL)
      current.setUTCDate(current.getUTCDate() + 7 * rrule.interval);
      // Reset to Monday of that week
      const newDow = current.getUTCDay();
      const newMondayOffset = newDow === 0 ? -6 : 1 - newDow;
      current.setUTCDate(current.getUTCDate() + newMondayOffset);
    } else {
      // For DAILY, WEEKLY (no BYDAY), MONTHLY, YEARLY
      if (rrule.freq === "MONTHLY" && rrule.byMonthDay !== null) {
        // Check if current day-of-month matches
        const dom = current.getUTCDate();
        if (rrule.byMonthDay.includes(dom)) {
          count++;
          if (current >= rangeStartDate && current < rangeEndDate) {
            const dtstr = dateToICal(current, isDateOnly, isUtc);
            if (!isExcluded(dtstr)) {
              results.push(dtstr);
            }
          }
        }
      } else {
        count++;
        if (current >= rangeStartDate && current < rangeEndDate) {
          const dtstr = dateToICal(current, isDateOnly, isUtc);
          if (!isExcluded(dtstr)) {
            results.push(dtstr);
          }
        }
      }

      // Advance to next occurrence
      switch (rrule.freq) {
        case "DAILY":
          current.setUTCDate(current.getUTCDate() + rrule.interval);
          break;
        case "WEEKLY":
          current.setUTCDate(current.getUTCDate() + 7 * rrule.interval);
          break;
        case "MONTHLY":
          current.setUTCMonth(current.getUTCMonth() + rrule.interval);
          break;
        case "YEARLY":
          current.setUTCFullYear(current.getUTCFullYear() + rrule.interval);
          break;
        default:
          current.setUTCDate(current.getUTCDate() + 1);
          break;
      }
    }
  }

  return results;
}

/**
 * Converts an iCal date/datetime string to a Date object.
 */
function icalToDate(dtValue: string): Date | null {
  try {
    const clean = dtValue.replace("Z", "").trim();
    if (clean.length >= 15) {
      // YYYYMMDDTHHmmss
      return new Date(Date.UTC(
        parseInt(clean.substring(0, 4), 10),
        parseInt(clean.substring(4, 6), 10) - 1,
        parseInt(clean.substring(6, 8), 10),
        parseInt(clean.substring(9, 11), 10),
        parseInt(clean.substring(11, 13), 10),
        parseInt(clean.substring(13, 15), 10)
      ));
    } else if (clean.length >= 8) {
      // YYYYMMDD
      return new Date(Date.UTC(
        parseInt(clean.substring(0, 4), 10),
        parseInt(clean.substring(4, 6), 10) - 1,
        parseInt(clean.substring(6, 8), 10)
      ));
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Converts a Date object back to an iCal date/datetime string, keeping the
 * master's form (UTC with "Z" suffix, or zoned/floating without).
 */
function dateToICal(date: Date, dateOnly: boolean, utc: boolean): string {
  const y = date.getUTCFullYear().toString();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  if (dateOnly) {
    return `${y}${m}${d}`;
  }
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return `${y}${m}${d}T${hh}${mm}${ss}${utc ? "Z" : ""}`;
}

/**
 * Parses "HH:mm" to total minutes.
 */
function parseTimeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Formats total minutes to "HH:mm".
 */
function formatMinutesToTime(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60) % 24;
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Parses a free-busy-query REPORT response (raw iCalendar text with
 * VFREEBUSY component) into CalDavEvent records.
 *
 * FREEBUSY lines have the format:
 *   FREEBUSY;FBTYPE=BUSY:20250210T140000Z/20250210T150000Z
 *   FREEBUSY:20250210T140000Z/20250210T150000Z,20250211T090000Z/20250211T100000Z
 *   FREEBUSY;FBTYPE=BUSY-TENTATIVE:20250212T080000Z/PT1H
 *
 * Each period is start/end or start/duration. Multiple periods can be
 * comma-separated on a single line.
 *
 * Ported from: CalDavClient.java parseFreeBusyResponse() lines 526-605
 */
export function parseFreeBusyResponse(icalBody: string): CalDavEvent[] {
  const events: CalDavEvent[] = [];

  // Unfold lines
  const unfolded = icalBody.replace(/\r?\n[ \t]/g, "");

  // Find the VFREEBUSY block
  const fbStart = unfolded.indexOf("BEGIN:VFREEBUSY");
  const fbEnd = unfolded.indexOf("END:VFREEBUSY");
  if (fbStart === -1 || fbEnd === -1) {
    return events;
  }

  const fbBlock = unfolded.substring(fbStart, fbEnd);

  // Find all FREEBUSY lines — must reset lastIndex for global regex
  FREEBUSY_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FREEBUSY_PATTERN.exec(fbBlock)) !== null) {
    const rawValue = match[1].trim();

    // Extract FBTYPE from parameters if present
    let fbType: FreeBusyType = "BUSY"; // default per RFC 4791
    let periodsStr = rawValue;

    // If the raw match contains parameters (e.g. "FBTYPE=BUSY:periods"),
    // split on the colon that separates params from value.
    const colonIdx = rawValue.indexOf(":");
    if (colonIdx >= 0 && rawValue.includes("=")) {
      // Has parameters before the colon
      const params = rawValue.substring(0, colonIdx);
      periodsStr = rawValue.substring(colonIdx + 1).trim();

      // Extract FBTYPE
      const fbTypeMatch = /FBTYPE=([A-Za-z-]+)/.exec(params);
      if (fbTypeMatch) {
        fbType = normalizeFbType(fbTypeMatch[1].toUpperCase());
      }
    }

    // FREE periods explicitly describe free time, not appointments
    if (fbType === "FREE") {
      continue;
    }

    // Parse comma-separated periods
    const periods = periodsStr.split(",");
    for (const period of periods) {
      const trimmed = period.trim();
      if (trimmed === "") {
        continue;
      }

      const slashIdx = trimmed.indexOf("/");
      if (slashIdx === -1) {
        console.warn("Invalid FREEBUSY period (no slash):", trimmed);
        continue;
      }

      const startStr = trimmed.substring(0, slashIdx);
      const endOrDuration = trimmed.substring(slashIdx + 1);

      // FREEBUSY periods are always in UTC (RFC 5545 §3.8.2.6); convert
      // start and end to the display time zone.
      const startUtc = icalDateTimeToUtc(startStr, null);
      if (startUtc === null) {
        console.warn(
          "Could not parse date from FREEBUSY period:",
          startStr
        );
        continue;
      }

      let endUtc: number | null;
      if (endOrDuration.startsWith("P")) {
        // ISO 8601 duration like PT1H, PT30M, PT1H30M
        const minutes = parseDurationMinutes(endOrDuration);
        endUtc = minutes !== null ? startUtc + minutes * 60000 : null;
      } else {
        endUtc = icalDateTimeToUtc(endOrDuration, null);
      }

      const start = utcToICalDateTime(startUtc);
      const end = endUtc !== null ? utcToICalDateTime(endUtc) : null;
      const date = parseICalDate(start)!;
      // The period end is exclusive, so a block ending at midnight does not
      // occupy the following day.
      const endDate = computeEndDate(start, end, null, date);

      events.push(
        makeEvent(
          null, date, endDate, parseICalTime(start), end !== null ? parseICalTime(end) : null,
          { status: fbType, classification: "PUBLIC", cancelled: false }, false
        )
      );
    }
  }

  return events;
}

// ─── Helper functions ────────────────────────────────────────────────────────

/**
 * Splits the remainder of a property line after the property name (starting
 * with ";" for parameters or ":" for the value) into params and value.
 */
function splitPropertyLine(rest: string): { params: string; value: string } {
  if (rest.startsWith(":")) {
    return { params: "", value: rest.substring(1).trim() };
  }
  const { params, value } = splitPropertyParamsAndValue(rest.substring(1));
  return { params, value: value.trim() };
}

/**
 * Returns the value of a property parameter (e.g. TZID) from a parameter
 * list like `TZID="W. Europe Standard Time";VALUE=DATE-TIME`, or null.
 */
function getICalParam(params: string, name: string): string | null {
  for (const part of splitICalParams(params)) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    if (part.substring(0, eqIdx).trim().toUpperCase() !== name) continue;
    return part.substring(eqIdx + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return null;
}

/**
 * Extracts a DATE / DATE-TIME property (DTSTART, DTEND, RECURRENCE-ID)
 * from a VEVENT block together with its resolved TZID.
 */
function extractDateTimeProperty(
  block: string,
  name: string,
  resolveTz: (tzid: string | null) => string | null
): DateTimeProp | null {
  const match = new RegExp(`^${name}([;:].*)$`, "m").exec(block);
  if (!match) return null;
  const { params, value } = splitPropertyLine(match[1]);
  if (value === "") return null;
  const isUtcOrDate = value.endsWith("Z") || !value.includes("T");
  return { value, tz: isUtcOrDate ? null : resolveTz(getICalParam(params, "TZID")) };
}

/**
 * Creates a memoizing TZID resolver for one iCalendar object, using
 * X-LIC-LOCATION hints from its VTIMEZONE components where available.
 */
function createTimeZoneResolver(unfolded: string): (tzid: string | null) => string | null {
  const hints = new Map<string, string>();
  VTIMEZONE_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = VTIMEZONE_PATTERN.exec(unfolded)) !== null) {
    const tzid = /^TZID[;:](.*)$/m.exec(m[1]);
    const location = /^X-LIC-LOCATION[;:](.*)$/m.exec(m[1]);
    if (tzid && location) {
      hints.set(tzid[1].trim(), location[1].trim());
    }
  }

  const cache = new Map<string, string | null>();
  return (tzid) => {
    if (tzid === null) return null;
    if (!cache.has(tzid)) {
      cache.set(tzid, resolveTimeZoneId(tzid, hints.get(tzid)));
    }
    return cache.get(tzid)!;
  };
}

/**
 * Extracts an iCalendar property value from a VEVENT block.
 * Handles property parameters like DTSTART;VALUE=DATE:20250210.
 *
 * Ported from: CalDavClient.java extractICalProperty() lines 494-507
 */
export function extractICalProperty(
  block: string,
  pattern: RegExp
): string | null {
  // Reset lastIndex for non-global patterns that might be reused
  const regex = new RegExp(pattern.source, pattern.flags.replace("g", ""));
  const match = regex.exec(block);
  if (match) {
    const value = match[1];
    // Handle property parameters like DTSTART;VALUE=DATE:20250210
    const colonIdx = value.indexOf(":");
    if (colonIdx >= 0 && value.includes("=")) {
      // Has parameters before the colon
      return value.substring(colonIdx + 1).trim();
    }
    return value.trim();
  }
  return null;
}

/**
 * Parses an iCalendar date/datetime string into an ISO date string "YYYY-MM-DD".
 * Supports formats: 20250210, 20250210T140000, 20250210T140000Z.
 *
 * Ported from: CalDavClient.java parseICalDate() lines 629-640
 */
export function parseICalDate(dtValue: string): string | null {
  try {
    // Strip timezone suffix
    const clean = dtValue.replace("Z", "").trim();
    if (clean.length >= 8) {
      const year = clean.substring(0, 4);
      const month = clean.substring(4, 6);
      const day = clean.substring(6, 8);
      return `${year}-${month}-${day}`;
    }
  } catch {
    console.warn("Failed to parse iCal date:", dtValue);
  }
  return null;
}

/**
 * Parses an iCalendar datetime string into an "HH:mm" time string.
 * Returns null for date-only values (all-day events).
 * Supports formats: 20250210T140000, 20250210T140000Z.
 *
 * Ported from: CalDavClient.java parseICalTime() lines 647-661
 */
export function parseICalTime(dtValue: string): string | null {
  try {
    const clean = dtValue.replace("Z", "").trim();
    if (clean.includes("T") && clean.length >= 15) {
      const timeStr = clean.substring(9); // HHmmss
      const hours = timeStr.substring(0, 2);
      const minutes = timeStr.substring(2, 4);
      return `${hours}:${minutes}`;
    }
  } catch {
    console.warn("Failed to parse iCal time:", dtValue);
  }
  return null;
}

/**
 * Calculates the end time by adding an ISO 8601 duration to a start time.
 * Supports simple durations like PT1H, PT30M, PT1H30M.
 * Returns null if the start time is null or the duration cannot be parsed.
 *
 * Ported from: CalDavClient.java parseDurationEndTime() lines 612-623
 */
export function parseDurationEndTime(
  startTime: string | null,
  duration: string
): string | null {
  if (startTime === null) {
    return null;
  }

  const durationMinutes = parseDurationMinutes(duration);
  if (durationMinutes === null) {
    return null;
  }

  // Wrap into the day of the end instant; the day span is tracked separately
  // via the event's endDate.
  const totalMinutes = parseTimeToMinutes(startTime) + durationMinutes;
  const wrapped = ((totalMinutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;

  return formatMinutesToTime(wrapped);
}

/**
 * Formats a date string "YYYY-MM-DD" into iCalendar date format "yyyyMMdd".
 *
 * Ported from: CalDavClient.java ICAL_DATE_FORMATTER (line 258)
 */
export function formatICalDate(isoDate: string): string {
  return isoDate.replace(/-/g, "");
}

/**
 * Splits an ORGANIZER/ATTENDEE property's parameter list (e.g.
 * `;CN="Doe, John";SCHEDULE-STATUS=1.1`) into individual `KEY=value` parts.
 * Respects double-quoted values so a semicolon inside a quoted CN isn't
 * mistaken for a parameter separator.
 */
function splitICalParams(params: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of params) {
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === ";" && !inQuotes) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current !== "") parts.push(current);
  return parts;
}

/**
 * Splits the parameter/value portion of a property line (everything after
 * the property name) at the first colon that isn't inside a quoted
 * parameter value, per RFC 5545 §3.2 (quoted param-values may contain ':'
 * and ';', which a naive first-colon split would misinterpret as the
 * params/value separator).
 */
function splitPropertyParamsAndValue(rest: string): { params: string; value: string } {
  let inQuotes = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      return { params: rest.substring(0, i), value: rest.substring(i + 1) };
    }
  }
  return { params: rest, value: "" };
}

/**
 * Extracts a display name from an ORGANIZER/ATTENDEE property's parameters
 * and value, preferring the CN (common name) parameter over the raw
 * "mailto:" value.
 */
function extractDisplayName(params: string, value: string): string {
  for (const part of splitICalParams(params)) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    if (part.substring(0, eqIdx).trim().toUpperCase() !== "CN") continue;
    let cnValue = part.substring(eqIdx + 1).trim();
    if (cnValue.length >= 2 && cnValue.startsWith('"') && cnValue.endsWith('"')) {
      cnValue = cnValue.slice(1, -1);
    }
    return cnValue;
  }
  const mailtoMatch = /^mailto:(.+)$/i.exec(value.trim());
  if (mailtoMatch) {
    return mailtoMatch[1].trim();
  }
  return value.trim();
}

/**
 * Extracts the organizer's display name from a VEVENT block, or null if
 * no ORGANIZER property is present.
 */
function extractOrganizer(block: string): string | null {
  const regex = new RegExp(ORGANIZER_LINE_PATTERN.source, "m");
  const match = regex.exec(block);
  if (!match) return null;
  const { params, value } = splitPropertyParamsAndValue(match[1]);
  return extractDisplayName(params, value);
}

/**
 * Extracts the display names of all attendees from a VEVENT block.
 * A VEVENT may contain multiple ATTENDEE lines, one per participant.
 */
function extractAttendees(block: string): string[] {
  const regex = new RegExp(ATTENDEE_LINE_PATTERN.source, ATTENDEE_LINE_PATTERN.flags);
  const attendees: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(block)) !== null) {
    const { params, value } = splitPropertyParamsAndValue(match[1]);
    attendees.push(extractDisplayName(params, value));
  }
  return attendees;
}

/**
 * Unescapes iCalendar TEXT value escape sequences (RFC 5545 §3.3.11):
 * "\n"/"\N" → newline, "\," → ",", "\;" → ";", "\\\\" → "\\".
 */
function unescapeICalText(value: string | null): string | null {
  if (value === null) return null;
  return value
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}
