/**
 * Schedule computation — pure functions for the weekly schedule grid.
 *
 * Ported from: CalDavView.java lines 63-716 (constants, slot generation,
 * event filtering, overlap detection, priority, CSS class, labels, tooltips,
 * and the "All Free" summary row computation).
 *
 * All functions are pure — they take data in and return results without
 * side effects. This makes them easy to test and reason about.
 */

import type { CalDavUser, CalDavEvent, SlotInfo, ScheduleRow, MergedCell, PositionedEvent, PositionedEventOwner } from "./types.js";

// ─── Constants ───────────────────────────────────────────────────────────────
// Ported from CalDavView.java lines 69-84

/** Schedule start time (inclusive). */
export const SCHEDULE_START = "07:00";

/** Schedule end time (exclusive). */
export const SCHEDULE_END = "19:00";

/** First and last representable time of a calendar day, used to clamp
 *  multi-day events to the day they are rendered on. */
export const DAY_START = "00:00";
export const DAY_END = "23:59";

/** Duration of each time slot in minutes. */
export const SLOT_MINUTES = 5;

/** Width of each slot column in pixels. */
export const SLOT_WIDTH_PX = 5;

/** Width of the user name column in pixels. */
export const USER_COL_WIDTH_PX = 160;

/**
 * Weekday indices (0 = Monday, 4 = Friday).
 * Matches Java's DayOfWeek.MONDAY(0) through DayOfWeek.FRIDAY(4)
 * as used in the slot key format "dayIdx-HH:mm".
 */
export const WEEKDAY_COUNT = 5;

/** Short day names for display. */
export const DAY_SHORT_NAMES = ["Mo", "Di", "Mi", "Do", "Fr"];

// ─── Time Slot Generation ────────────────────────────────────────────────────

/**
 * Generates the list of time slot start times as "HH:mm" strings.
 * Returns ["07:00", "07:30", "08:00", ..., "18:30"].
 *
 * Ported from: CalDavView.java constructor lines 139-143
 */
export function generateTimeSlots(): string[] {
  const slots: string[] = [];
  let totalMinutes = parseTimeToMinutes(SCHEDULE_START);
  const endMinutes = parseTimeToMinutes(SCHEDULE_END);

  while (totalMinutes < endMinutes) {
    slots.push(formatMinutesToTime(totalMinutes));
    totalMinutes += SLOT_MINUTES;
  }

  return slots;
}

/**
 * Generates all slot keys used as column identifiers.
 * Format: "dayIdx-HH:mm", e.g. "0-07:00", "0-07:30", ..., "4-18:30".
 *
 * Ported from: CalDavView.java constructor lines 144-148
 */
export function generateSlotKeys(): string[] {
  const keys: string[] = [];
  const timeSlots = generateTimeSlots();

  for (let dayIdx = 0; dayIdx < WEEKDAY_COUNT; dayIdx++) {
    for (const time of timeSlots) {
      keys.push(`${dayIdx}-${time}`);
    }
  }

  return keys;
}

// ─── Event Filtering ─────────────────────────────────────────────────────────

/**
 * Filters events to those occurring on a specific day.
 *
 * Multi-day events are returned as the fragment that falls on `dayDate`:
 * their start and end times are clamped to the day boundaries, so a
 * 17:00 → 09:00 overnight event yields "17:00 – 23:59" on the first day and
 * "00:00 – 09:00" on the second instead of a nonsensical 17:00 – 09:00 block
 * on both.
 *
 * Ported from: CalDavView.java filterEventsForDay() lines 604-608
 *
 * @param events  all events for the user in the current week
 * @param dayDate the date to filter by, as ISO string "YYYY-MM-DD"
 */
export function filterEventsForDay(
  events: CalDavEvent[],
  dayDate: string
): CalDavEvent[] {
  return events
    .filter((e) => e.date <= dayDate && e.endDate >= dayDate)
    .map((e) => clampEventToDay(e, dayDate));
}

/**
 * Returns the portion of an event that falls on `dayDate`. Single-day and
 * all-day events (null times) are returned unchanged.
 */
function clampEventToDay(event: CalDavEvent, dayDate: string): CalDavEvent {
  if (event.date === event.endDate) return event;
  if (event.startTime === null || event.endTime === null) return event;

  const startTime = event.date === dayDate ? event.startTime : DAY_START;
  const endTime = event.endDate === dayDate ? event.endTime : DAY_END;
  if (startTime === event.startTime && endTime === event.endTime) return event;

  return { ...event, startTime, endTime };
}

/**
 * Finds events that overlap with the given time slot.
 *
 * A slot [slotStart, slotEnd) is overlapped by an event if:
 *   event.startTime < slotEnd AND event.endTime > slotStart
 * All-day events (null start/end times) overlap all slots.
 *
 * Ported from: CalDavView.java findOverlappingEvents() lines 616-628
 *
 * @param dayEvents events for a single day
 * @param slotStart slot start time as "HH:mm"
 * @param slotEnd   slot end time as "HH:mm"
 */
export function findOverlappingEvents(
  dayEvents: CalDavEvent[],
  slotStart: string,
  slotEnd: string
): CalDavEvent[] {
  return dayEvents.filter((event) => {
    // All-day events overlap every slot
    if (event.startTime === null || event.endTime === null) {
      return true;
    }
    // Standard overlap check: event.start < slotEnd && event.end > slotStart
    return event.startTime < slotEnd && event.endTime > slotStart;
  });
}

// ─── Event Priority & Selection ──────────────────────────────────────────────

/**
 * Returns a numeric priority for an event based on its free/busy type.
 * Higher values = more significant. Cancelled events rank lowest.
 *
 * Ported from: CalDavView.java eventPriority() lines 647-654
 */
export function eventPriority(event: CalDavEvent): number {
  if (event.cancelled) return 0;
  switch (event.status) {
    case "BUSY-UNAVAILABLE":
      return 4;
    case "BUSY":
      return 3;
    case "BUSY-TENTATIVE":
      return 2;
    case "FREE":
      return 1;
  }
}

/**
 * Selects the most "significant" event for display when multiple events
 * overlap a slot. Priority: BUSY-UNAVAILABLE > BUSY > BUSY-TENTATIVE > FREE
 * > cancelled. Among equal priority, prefers accessible events (which have details).
 *
 * Ported from: CalDavView.java selectPrimaryEvent() lines 635-645
 */
export function selectPrimaryEvent(events: CalDavEvent[]): CalDavEvent {
  let best = events[0];
  for (const event of events) {
    if (eventPriority(event) > eventPriority(best)) {
      best = event;
    } else if (
      eventPriority(event) === eventPriority(best) &&
      event.accessible &&
      !best.accessible
    ) {
      best = event;
    }
  }
  return best;
}

// ─── Status helpers ──────────────────────────────────────────────────────────

/**
 * Whether an event definitely blocks its time (BUSY or BUSY-UNAVAILABLE and
 * not cancelled). Tentative, free and cancelled events do not.
 */
export function blocksTime(event: CalDavEvent): boolean {
  return !event.cancelled && (event.status === "BUSY" || event.status === "BUSY-UNAVAILABLE");
}

/**
 * Whether an event is tentative (BUSY-TENTATIVE and not cancelled).
 */
export function isTentative(event: CalDavEvent): boolean {
  return !event.cancelled && event.status === "BUSY-TENTATIVE";
}

/**
 * Whether an event is classified as private or confidential.
 */
export function isPrivateEvent(event: CalDavEvent): boolean {
  return event.classification === "PRIVATE" || event.classification === "CONFIDENTIAL";
}

/**
 * Returns the German display label for an event's availability
 * (Outlook's "Anzeigen als").
 */
export function getAvailabilityLabel(event: CalDavEvent): string {
  if (event.cancelled) return "Abgesagt";
  switch (event.status) {
    case "BUSY-TENTATIVE":
      return "Mit Vorbehalt";
    case "BUSY-UNAVAILABLE":
      return "Abwesend";
    case "FREE":
      return "Frei";
    case "BUSY":
      return "Gebucht";
  }
}

/**
 * Returns the German display label for an event's classification (CLASS).
 */
export function getClassificationLabel(event: CalDavEvent): string {
  switch (event.classification) {
    case "PRIVATE":
      return "Privat";
    case "CONFIDENTIAL":
      return "Vertraulich";
    default:
      return "Öffentlich";
  }
}

/** Label shown for private events whose details are not visible. */
const PRIVATE_LABEL = "\u{1F512} Privat";

/** Tooltip title for private events whose details are not visible. */
const PRIVATE_TITLE = "\u{1F512} Privater Termin";

// ─── CSS Class & Label ───────────────────────────────────────────────────────

/**
 * Determines the CSS class(es) for a slot based on the primary event.
 *
 * - Base color: "slot-busy" (details visible, blue), "slot-busy-fb" (free/busy
 *   only, orange), "slot-busy-unavailable" (out of office, red),
 *   "slot-free-event" (shown as free) or "slot-cancelled" (cancelled)
 * - Modifiers: "slot-tentative" (hatched) and "slot-private" (private /
 *   confidential event)
 *
 * Ported from: CalDavView.java getCssClassForEvent() lines 659-670
 */
export function getCssClassForEvent(event: CalDavEvent): string {
  const classes: string[] = [];
  const baseBusy = event.accessible ? "slot-busy" : "slot-busy-fb";
  if (event.cancelled) {
    classes.push("slot-cancelled");
  } else {
    switch (event.status) {
      case "BUSY-UNAVAILABLE":
        classes.push("slot-busy-unavailable");
        break;
      case "FREE":
        classes.push("slot-free-event");
        break;
      case "BUSY-TENTATIVE":
        classes.push(baseBusy, "slot-tentative");
        break;
      case "BUSY":
        classes.push(baseBusy);
        break;
    }
  }
  if (isPrivateEvent(event)) {
    classes.push("slot-private");
  }
  return classes.join(" ");
}

/**
 * Returns a short label for a slot cell. Shows the event summary
 * (truncated) for accessible events, or null for free-busy only.
 *
 * Ported from: CalDavView.java getSlotLabel() lines 676-682
 */
export function getSlotLabel(event: CalDavEvent, colSpan: number = 1): string | null {
  if (!(event.accessible && event.summary !== null)) {
    // Private appointments are shown, but without any details. The short
    // fixed label is not truncated here (the cell clips it via CSS).
    return isPrivateEvent(event) ? PRIVATE_LABEL : null;
  }
  const text = event.summary;
  // Scale max characters based on available width (colSpan * 5px column width)
  // Approximate 6px per character at the small font size
  const maxChars = Math.max(8, Math.floor((colSpan * 5) / 6));
  return text.length > maxChars
    ? text.substring(0, maxChars - 1) + "\u2026"
    : text;
}

/**
 * Returns a composite key that uniquely identifies an event instance.
 * Used to detect when consecutive time slots represent the same event,
 * enabling colSpan merging in the schedule grid.
 */
export function getEventKey(event: CalDavEvent): string {
  return `${event.date}|${event.startTime}|${event.endTime}|${event.summary}|${event.status}|${event.classification ?? "PUBLIC"}|${event.cancelled === true}|${event.accessible}`;
}

/**
 * Returns candidate keys identifying "the same" underlying appointment
 * across different users' calendars (e.g. a meeting invite that appears
 * both in the organizer's and an attendee's calendar). Two events are
 * considered the same appointment if they share *any* key in common — not
 * just their first/preferred one.
 *
 * Includes both the iCalendar UID (stable and unambiguous when consistent)
 * and a date/time/summary fallback, since some CalDAV backends assign a
 * *different* UID to each attendee's copy of the same meeting (e.g. a
 * Microsoft "Global Object ID" hex blob on one side vs. a plain UUID on
 * the other) — relying on UID alone would then never match, even though
 * the events are otherwise identical. Free-busy-only (inaccessible) events
 * are never matched: they carry neither a UID nor a summary, so any match
 * would just be two unrelated busy blocks that happen to align.
 */
export function getSharedEventKeys(event: CalDavEvent): string[] {
  if (!event.accessible) return [];
  const keys: string[] = [];
  if (event.uid) keys.push(`uid:${event.uid}`);
  if (event.summary) keys.push(`fallback:${event.date}|${event.startTime}|${event.endTime}|${event.summary}`);
  return keys;
}

/**
 * Builds a tooltip string listing all overlapping events in a slot.
 * Shows event summaries and exact times for accessible events, "Privater
 * Termin" for private events without details, or just the busy type for
 * free-busy-only events. Non-default availability (tentative, free, out of
 * office, cancelled) is added as a separate "Status:" line, so the first line
 * keeps the "Summary (HH:mm - HH:mm)" format used by `recomputeLabel`.
 *
 * Ported from: CalDavView.java buildTooltip() lines 689-716
 *
 * @param events    overlapping events for this slot
 * @param _slotStart slot start time (unused but kept for API parity)
 * @param _slotEnd   slot end time (unused but kept for API parity)
 */
export function buildTooltip(
  events: CalDavEvent[],
  _slotStart: string,
  _slotEnd: string
): string | null {
  if (events.length === 0) {
    return null;
  }

  const lines: string[] = [];
  for (const event of events) {
    const hasDetails = event.accessible && event.summary !== null;
    const isPrivate = !hasDetails && isPrivateEvent(event);
    let line = hasDetails
      ? event.summary!
      : isPrivate
        ? PRIVATE_TITLE
        : getAvailabilityLabel(event); // free-busy only
    if (event.startTime !== null && event.endTime !== null) {
      line += ` (${formatTimeForDisplay(event.startTime)} - ${formatTimeForDisplay(event.endTime)})`;
    }
    if ((hasDetails || isPrivate) && (event.status !== "BUSY" || event.cancelled)) {
      line += `\nStatus: ${getAvailabilityLabel(event)}`;
    }
    if (hasDetails && isPrivateEvent(event)) {
      line += `\nVertraulichkeit: ${getClassificationLabel(event)}`;
    }
    if (hasDetails && event.location) {
      line += `\nOrt: ${event.location}`;
    }
    if (hasDetails && event.attendees && event.attendees.length > 0) {
      line += `\nTeilnehmer: ${event.attendees.join("; ")}`;
    }
    lines.push(line);
  }

  return lines.join("\n");
}

// ─── Slot Computation ────────────────────────────────────────────────────────

/**
 * Computes slot statuses for a single user based on their events.
 *
 * Ported from: CalDavView.java computeUserSlots() lines 538-576
 *
 * @param events     events for the user in the current week
 * @param weekStart  the Monday of the displayed week as ISO date "YYYY-MM-DD"
 * @param hasFailed  whether the event fetch failed for this user
 */
export function computeUserSlots(
  events: CalDavEvent[],
  weekStart: string,
  hasFailed: boolean
): Record<string, SlotInfo> {
  const slots: Record<string, SlotInfo> = {};
  const timeSlots = generateTimeSlots();

  for (let dayIdx = 0; dayIdx < WEEKDAY_COUNT; dayIdx++) {
    const dayDate = addDays(weekStart, dayIdx);

    // Get events for this day
    const dayEvents = filterEventsForDay(events, dayDate);

    for (const time of timeSlots) {
      const key = `${dayIdx}-${time}`;
      const slotEnd = addMinutesToTime(time, SLOT_MINUTES);

      if (hasFailed) {
        slots[key] = {
          cssClass: "schedule-error-cell",
          label: "?",
          tooltip: "Laden fehlgeschlagen",
          busy: true,
          eventKey: null,
          events: [],
        };
        continue;
      }

      // Find events that overlap with this slot
      const overlapping = findOverlappingEvents(dayEvents, time, slotEnd);

      if (overlapping.length === 0) {
        // Free slot
        slots[key] = { cssClass: "", label: null, tooltip: null, busy: false, eventKey: null, events: [] };
      } else {
        // Occupied slot - determine the most significant event for display.
        // Only definitely busy events make the slot busy; tentative events
        // mark it as tentative, free and cancelled events leave it free.
        const primaryEvent = selectPrimaryEvent(overlapping);
        const cssClass = getCssClassForEvent(primaryEvent);
        const label = getSlotLabel(primaryEvent);
        const tooltip = buildTooltip(overlapping, time, slotEnd);
        const eventKey = getEventKey(primaryEvent);
        const busy = blocksTime(primaryEvent);
        const tentative = !busy && isTentative(primaryEvent);

        slots[key] = { cssClass, label, tooltip, busy, tentative, eventKey, events: overlapping };
      }
    }
  }

  return slots;
}

/**
 * Computes the "All Free" row slots based on all user rows.
 * For each slot key: if no user row has busy=true, the slot is "all free".
 * If it is all free except for tentative appointments, it is marked as
 * "all free (tentative)" instead.
 *
 * Ported from: CalDavView.java computeAllFreeSlots() lines 581-599
 */
export function computeAllFreeSlots(
  userRows: ScheduleRow[]
): Record<string, SlotInfo> {
  const slots: Record<string, SlotInfo> = {};
  const slotKeys = generateSlotKeys();

  for (const key of slotKeys) {
    const allFree = userRows.every((row) => {
      const slot = row.slots[key];
      return slot === undefined || !slot.busy;
    });
    const anyTentative = userRows.some((row) => row.slots[key]?.tentative === true);

    if (allFree && anyTentative) {
      slots[key] = {
        cssClass: "slot-all-free-tentative",
        label: null,
        tooltip: "Alle frei, aber mit Terminen unter Vorbehalt",
        busy: false,
        tentative: true,
        eventKey: null,
        events: [],
      };
    } else if (allFree) {
      slots[key] = {
        cssClass: "slot-all-free",
        label: null,
        tooltip: "Alle Benutzer sind frei",
        busy: false,
        eventKey: null,
        events: [],
      };
    } else {
      slots[key] = {
        cssClass: "slot-not-all-free",
        label: null,
        tooltip: null,
        busy: true,
        eventKey: null,
        events: [],
      };
    }
  }

  return slots;
}

/**
 * Merges consecutive slots belonging to the same event into single cells
 * with colSpan > 1. Free slots, error slots, and summary row slots remain
 * as individual cells (colSpan = 1). Events never merge across day boundaries.
 *
 * After merging, the label of the merged cell is recomputed to take advantage
 * of the wider available space.
 *
 * @param slots     the flat slot map (e.g. from computeUserSlots)
 * @param timeSlots the list of time slot start times (e.g. from generateTimeSlots)
 */
export function computeMergedCells(
  slots: Record<string, SlotInfo>,
  timeSlots: string[]
): MergedCell[] {
  const merged: MergedCell[] = [];

  for (let dayIdx = 0; dayIdx < WEEKDAY_COUNT; dayIdx++) {
    let i = 0;
    while (i < timeSlots.length) {
      const time = timeSlots[i];
      const key = `${dayIdx}-${time}`;
      const slot = slots[key];
      const isFirstSlotOfDay = i === 0;

      if (slot && slot.eventKey !== null) {
        // Start of a busy event — try to merge consecutive slots with same eventKey
        let colSpan = 1;
        while (
          i + colSpan < timeSlots.length &&
          slots[`${dayIdx}-${timeSlots[i + colSpan]}`]?.eventKey === slot.eventKey
        ) {
          colSpan++;
        }

        // Check if right edge aligns with a full hour
        const nextTime = i + colSpan < timeSlots.length
          ? timeSlots[i + colSpan]
          : SCHEDULE_END;
        const endsAtFullHour = nextTime.endsWith(":00");

        // Recompute label with wider available space
        const label = slot.label !== null
          ? recomputeLabel(slot.label, slot.tooltip, colSpan)
          : null;

        merged.push({
          key,
          colSpan,
          slot: { ...slot, label },
          isFirstSlotOfDay,
          dayIdx,
          endsAtFullHour,
        });

        i += colSpan;
      } else {
        // Free slot, error slot, or summary slot — no merging
        const nextTime = i + 1 < timeSlots.length
          ? timeSlots[i + 1]
          : SCHEDULE_END;
        const endsAtFullHour = nextTime.endsWith(":00");

        merged.push({
          key,
          colSpan: 1,
          slot: slot ?? { cssClass: "", label: null, tooltip: null, busy: false, eventKey: null, events: [] },
          isFirstSlotOfDay,
          dayIdx,
          endsAtFullHour,
        });
        i++;
      }
    }
  }

  return merged;
}

/**
 * Recomputes a slot label to take advantage of a wider merged cell.
 * Extracts the full summary from the tooltip (which contains untruncated text)
 * and truncates it to fit the available width.
 *
 * @param currentLabel the currently truncated label
 * @param tooltip      the tooltip string (contains the full summary)
 * @param colSpan      number of columns the merged cell spans
 */
function recomputeLabel(
  currentLabel: string,
  tooltip: string | null,
  colSpan: number
): string {
  // Calculate max characters based on available width
  // Each column is 5px wide, approximate 6px per character
  const maxChars = Math.max(8, Math.floor((colSpan * 5) / 6));

  // Extract full summary from tooltip if available
  // Tooltip format for accessible events: "Summary (HH:mm - HH:mm)"
  let fullSummary = currentLabel;
  if (tooltip) {
    const firstLine = tooltip.split("\n")[0];
    // Remove the time suffix like " (10:00 - 11:00)"
    const match = firstLine.match(/^(.+?)\s*\(\d+:\d+\s*-\s*\d+:\d+\)$/);
    if (match) {
      fullSummary = match[1];
    } else {
      fullSummary = firstLine;
    }
  }

  return fullSummary.length > maxChars
    ? fullSummary.substring(0, maxChars - 1) + "\u2026"
    : fullSummary;
}

/**
 * Builds the list of schedule rows: one per user + the "All Free" summary row.
 *
 * Ported from: CalDavView.java buildScheduleRows() lines 518-533
 *
 * @param selectedUsers  ordered list of selected users
 * @param userEvents     map of user href to events for the current week
 * @param failedUsers    set of user hrefs whose fetch failed
 * @param weekStart      Monday of the displayed week as ISO date "YYYY-MM-DD"
 */
export function buildScheduleRows(
  selectedUsers: CalDavUser[],
  userEvents: Map<string, CalDavEvent[]>,
  failedUsers: Set<string>,
  weekStart: string
): ScheduleRow[] {
  const rows: ScheduleRow[] = [];

  // One row per user
  for (const user of selectedUsers) {
    const events = userEvents.get(user.href) ?? [];
    const hasFailed = failedUsers.has(user.href);
    const slots = computeUserSlots(events, weekStart, hasFailed);
    rows.push({ user, slots });
  }

  // "All Free" summary row
  const allFreeSlots = computeAllFreeSlots(rows);
  rows.push({ user: null, slots: allFreeSlots });

  return rows;
}

// ─── Date/Time Helpers ───────────────────────────────────────────────────────
// Small utility functions for time arithmetic using "HH:mm" strings and
// "YYYY-MM-DD" date strings. Avoids the complexity of Date objects.

/**
 * Parses a "HH:mm" time string into total minutes since midnight.
 */
function parseTimeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

/**
 * Formats total minutes since midnight into a "HH:mm" string.
 * Uses leading zeros consistently (e.g. "07:00").
 */
function formatMinutesToTime(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60) % 24;
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/**
 * Adds minutes to an "HH:mm" time and returns the resulting "HH:mm" string.
 */
function addMinutesToTime(time: string, minutesToAdd: number): string {
  return formatMinutesToTime(parseTimeToMinutes(time) + minutesToAdd);
}

/**
 * Adds days to an ISO date string "YYYY-MM-DD" and returns the result
 * as an ISO date string.
 */
export function addDays(isoDate: string, days: number): string {
  const date = new Date(isoDate + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return (
    date.getUTCFullYear().toString() +
    "-" +
    String(date.getUTCMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getUTCDate()).padStart(2, "0")
  );
}

/**
 * Formats an "HH:mm" time string for display purposes.
 * Strips the leading zero from the hour to match the Java TIME_FORMATTER
 * pattern "H:mm" (e.g. "07:00" -> "7:00", "14:30" -> "14:30").
 *
 * Ported from: CalDavView.java TIME_FORMATTER = DateTimeFormatter.ofPattern("H:mm")
 */
export function formatTimeForDisplay(time: string): string {
  if (time.startsWith("0")) {
    return time.substring(1);
  }
  return time;
}

/**
 * Returns the Monday of the week containing the given date (or today if
 * no date is provided). Returns an ISO date string "YYYY-MM-DD".
 *
 * Ported from: CalDavView.java line 151 — LocalDate.now().with(previousOrSame(MONDAY))
 */
export function getMondayOfWeek(date?: Date): string {
  const d = date ? new Date(date) : new Date();
  // getDay(): 0=Sun, 1=Mon, ..., 6=Sat
  const dayOfWeek = d.getDay();
  // Calculate offset to Monday: Sun(0)->-6, Mon(1)->0, Tue(2)->-1, ..., Sat(6)->-5
  const offset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  d.setDate(d.getDate() + offset);

  return (
    d.getFullYear().toString() +
    "-" +
    String(d.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(d.getDate()).padStart(2, "0")
  );
}

/**
 * Formats a week range for display: "Feb 10 - Feb 14, 2025".
 *
 * Ported from: CalDavView.java updateWeekLabel() lines 307-312
 *
 * @param weekStart Monday of the week as ISO date "YYYY-MM-DD"
 */
export function formatWeekLabel(weekStart: string): string {
  const monday = new Date(weekStart + "T00:00:00Z");
  const friday = new Date(monday);
  friday.setUTCDate(friday.getUTCDate() + 4);

  const monthNames = [
    "Jan",
    "Feb",
    "Mär",
    "Apr",
    "Mai",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Okt",
    "Nov",
    "Dez",
  ];

  const monMonth = monthNames[monday.getUTCMonth()];
  const monDay = monday.getUTCDate();
  const friMonth = monthNames[friday.getUTCMonth()];
  const friDay = friday.getUTCDate();
  const year = monday.getUTCFullYear();

  return `${monDay}. ${monMonth} - ${friDay}. ${friMonth} ${year}`;
}

/**
 * Returns the date string for a specific weekday within the given week.
 *
 * @param weekStart Monday of the week as ISO date "YYYY-MM-DD"
 * @param dayIdx    weekday index (0=Mon, 1=Tue, ..., 4=Fri)
 */
export function getWeekdayDate(weekStart: string, dayIdx: number): string {
  return addDays(weekStart, dayIdx);
}

/**
 * Formats a date string for display as day header: "Mon Feb 10".
 *
 * @param weekStart Monday of the week as ISO date "YYYY-MM-DD"
 * @param dayIdx    weekday index (0=Mon, ..., 4=Fri)
 */
export function formatDayHeader(weekStart: string, dayIdx: number): string {
  const dateStr = addDays(weekStart, dayIdx);
  const date = new Date(dateStr + "T00:00:00Z");

  const monthNames = [
    "Jan",
    "Feb",
    "Mär",
    "Apr",
    "Mai",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Okt",
    "Nov",
    "Dez",
  ];

  return `${DAY_SHORT_NAMES[dayIdx]} ${date.getUTCDate()}. ${monthNames[date.getUTCMonth()]}`;
}

// ─── Calendar View: Overlap / Stacking Layout ────────────────────────────────

/** Height in pixels per hour in the calendar view. */
export const HOUR_HEIGHT_PX = 60;

/** Total number of hours displayed (07:00 to 19:00). */
const SCHEDULE_HOURS = 12;

/** Total grid height in px for the time area. */
export const CALENDAR_GRID_HEIGHT = HOUR_HEIGHT_PX * SCHEDULE_HOURS;

/** Start of the schedule as minutes since midnight. */
const SCHEDULE_START_MINUTES = 7 * 60;

/** End of the schedule as minutes since midnight. */
const SCHEDULE_END_MINUTES = 19 * 60;

/**
 * Converts a "HH:mm" time string to a pixel offset from the top of the
 * calendar grid, clamping to the visible range [07:00, 19:00].
 */
export function timeToPixels(time: string): number {
  const minutes = parseTimeToMinutes(time);
  const clamped = Math.max(SCHEDULE_START_MINUTES, Math.min(minutes, SCHEDULE_END_MINUTES));
  return ((clamped - SCHEDULE_START_MINUTES) / 60) * HOUR_HEIGHT_PX;
}

/**
 * Represents a single event with its resolved start/end minute offsets
 * (relative to SCHEDULE_START) and an assigned layout column.
 */
interface LayoutEntry {
  event: CalDavEvent;
  user: CalDavUser;
  userIndex: number;
  owners: PositionedEventOwner[];
  startMin: number; // minutes from SCHEDULE_START
  endMin: number;
  col: number;      // assigned column within its overlap group
}

/**
 * Assigns non-overlapping column indices to a list of events that
 * may overlap each other (classic "event packing" algorithm).
 *
 * 1. Sort by start time, then by duration descending.
 * 2. Greedily assign each event to the first column where it doesn't
 *    overlap any previously placed event.
 *
 * Returns a list of `LayoutEntry` objects with `col` filled in,
 * plus the total number of columns used (`maxCol + 1`).
 */
export function layoutOverlappingEvents(
  events: { event: CalDavEvent; user: CalDavUser; userIndex: number; owners?: PositionedEventOwner[] }[]
): { entries: LayoutEntry[]; totalColumns: number } {
  if (events.length === 0) {
    return { entries: [], totalColumns: 0 };
  }

  // Convert to layout entries with resolved minutes
  const entries: LayoutEntry[] = events.map((e) => {
    const startMin = e.event.startTime
      ? Math.max(0, parseTimeToMinutes(e.event.startTime) - SCHEDULE_START_MINUTES)
      : 0;
    const endMin = e.event.endTime
      ? Math.min(SCHEDULE_END_MINUTES - SCHEDULE_START_MINUTES, parseTimeToMinutes(e.event.endTime) - SCHEDULE_START_MINUTES)
      : SCHEDULE_END_MINUTES - SCHEDULE_START_MINUTES;
    const owners = e.owners ?? [{ user: e.user, userIndex: e.userIndex }];
    return { ...e, owners, startMin, endMin: Math.max(endMin, startMin + 5), col: 0 };
  });

  // Sort by start time ascending, then by duration descending (longer events first)
  entries.sort((a, b) => {
    if (a.startMin !== b.startMin) return a.startMin - b.startMin;
    return (b.endMin - b.startMin) - (a.endMin - a.startMin);
  });

  // Greedy column assignment
  // columns[c] = end minute of the last event placed in column c
  const columns: number[] = [];

  for (const entry of entries) {
    let placed = false;
    for (let c = 0; c < columns.length; c++) {
      if (columns[c] <= entry.startMin) {
        entry.col = c;
        columns[c] = entry.endMin;
        placed = true;
        break;
      }
    }
    if (!placed) {
      entry.col = columns.length;
      columns.push(entry.endMin);
    }
  }

  return { entries, totalColumns: columns.length };
}

/**
 * Builds `PositionedEvent[]` for a single day in the calendar view.
 *
 * For each selected user, collects their events on the given day, merges
 * entries that represent the same underlying appointment across different
 * users' calendars (see `getSharedEventKeys`) into a single multi-owner
 * entry, runs the overlap layout algorithm, and computes pixel coordinates
 * for absolute positioning within the day column.
 *
 * @param users         ordered list of selected users
 * @param userEvents    map of user href → events for the week
 * @param dayDate       ISO date string "YYYY-MM-DD" for this day
 * @returns array of events with layout positions
 */
export function buildPositionedEventsForDay(
  users: CalDavUser[],
  userEvents: Map<string, CalDavEvent[]>,
  dayDate: string
): PositionedEvent[] {
  // Collect all events across all users for this day, merging events that
  // match the same shared-event key into a single entry with multiple owners.
  const merged: { event: CalDavEvent; owners: PositionedEventOwner[] }[] = [];
  const byKey = new Map<string, { event: CalDavEvent; owners: PositionedEventOwner[] }>();

  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    const events = userEvents.get(user.href) ?? [];
    const dayEvents = filterEventsForDay(events, dayDate);
    for (const event of dayEvents) {
      // Skip events without times (all-day) for now — they'd go in a
      // separate header row. We still include them but render them as
      // spanning the full day.
      const owner: PositionedEventOwner = { user, userIndex: i };
      const keys = getSharedEventKeys(event);
      // Match against ANY of this event's keys — a UID match and a
      // content-based (date/time/summary) match are both sufficient, since
      // some CalDAV backends assign different UIDs per attendee copy.
      let existing: { event: CalDavEvent; owners: PositionedEventOwner[] } | undefined;
      for (const key of keys) {
        existing = byKey.get(key);
        if (existing) break;
      }
      if (existing) {
        // The same appointment can appear more than once in a single user's
        // calendar (duplicate copies). Count each person only once per
        // merged event so a solo appointment is not rendered as shared.
        if (!existing.owners.some((o) => o.user.href === user.href)) {
          existing.owners.push(owner);
        }
        for (const key of keys) byKey.set(key, existing);
        continue;
      }
      const mergedEntry = { event, owners: [owner] };
      merged.push(mergedEntry);
      for (const key of keys) byKey.set(key, mergedEntry);
    }
  }

  const allEvents = merged.map((m) => ({
    event: m.event,
    user: m.owners[0].user,
    userIndex: m.owners[0].userIndex,
    owners: m.owners,
  }));

  const { entries, totalColumns } = layoutOverlappingEvents(allEvents);

  // Convert layout entries to positioned events
  return entries.map((entry) => {
    const top = (entry.startMin / 60) * HOUR_HEIGHT_PX;
    const height = Math.max(((entry.endMin - entry.startMin) / 60) * HOUR_HEIGHT_PX, 4);
    const width = 1 / totalColumns;
    const left = entry.col * width;

    return {
      event: entry.event,
      user: entry.user,
      userIndex: entry.userIndex,
      owners: entry.owners,
      top,
      height,
      left,
      width,
    };
  });
}

/**
 * Returns a list of hour labels for the calendar time gutter.
 * E.g. ["7:00", "8:00", ..., "18:00"]
 */
export function generateHourLabels(): string[] {
  const labels: string[] = [];
  for (let h = 7; h < 19; h++) {
    labels.push(`${h}:00`);
  }
  return labels;
}
