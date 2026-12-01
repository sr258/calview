/**
 * TypeScript data model — ported from Java records.
 *
 * Design note: Using plain date/time strings instead of Date objects
 * avoids timezone pitfalls. CalDAV times (UTC or with TZID) are converted
 * to the display time zone (see services/timezone.ts) while parsing, so all
 * dates and times below are local wall-clock values.
 * - Dates are ISO strings: "2025-02-10"
 * - Times are "HH:mm" strings: "14:00"
 */

/**
 * Represents a user (principal) discovered on a CalDAV server.
 *
 * Ported from: CalDavUser.java
 *
 * @property displayName - the human-readable name of the user
 * @property href - the URL or path of the user's principal collection
 */
export interface CalDavUser {
  displayName: string;
  href: string;
}

/**
 * Free/busy type of an event or free-busy period (RFC 5545 FBTYPE).
 *
 * - "BUSY": regular, confirmed busy time
 * - "BUSY-TENTATIVE": tentatively busy (e.g. STATUS:TENTATIVE)
 * - "BUSY-UNAVAILABLE": unavailable / out of office
 * - "FREE": the event does not block time (TRANSP:TRANSPARENT, Outlook "Frei", or cancelled)
 */
export type FreeBusyType = "BUSY" | "BUSY-TENTATIVE" | "BUSY-UNAVAILABLE" | "FREE";

/**
 * Access classification of an event (iCalendar CLASS property).
 */
export type EventClassification = "PUBLIC" | "PRIVATE" | "CONFIDENTIAL";

/**
 * Represents an event (appointment) from a CalDAV calendar.
 *
 * Ported from: CalDavEvent.java
 *
 * @property summary - the name/summary of the event, or null if the calendar is restricted
 * @property date - the (first) date of the event as ISO string "YYYY-MM-DD"
 * @property endDate - the last date of the event as ISO string "YYYY-MM-DD" (inclusive);
 *                     equal to `date` for single-day events
 * @property startTime - the start time as "HH:mm", or null for all-day events
 * @property endTime - the end time as "HH:mm", or null for all-day events
 * @property status - how the event affects the owner's availability, as a free/busy type
 *                    (RFC 5545 FBTYPE). For calendar-query events it is derived from the
 *                    VEVENT's STATUS, TRANSP and (if present) Outlook's X-MICROSOFT-CDO-BUSYSTATUS;
 *                    for free-busy-only events it is the FBTYPE of the FREEBUSY period.
 *                    Cancelled events always have "FREE".
 * @property classification - the event's access classification (iCalendar CLASS). "PRIVATE"
 *                    and "CONFIDENTIAL" events from other people's calendars are delivered
 *                    without details (see `accessible`). Defaults to "PUBLIC".
 * @property cancelled - whether the event has STATUS:CANCELLED. Cancelled events are still
 *                    shown (struck through), but never count as busy time.
 * @property accessible - whether the event details are visible to the current user
 * @property location - the LOCATION property value, or null if absent or inaccessible
 * @property description - the DESCRIPTION property value, or null if absent or inaccessible
 * @property organizer - the organizer's display name (from ORGANIZER's CN, falling back to the
 *                       mailto address), or null if absent or inaccessible
 * @property attendees - display names of all attendees (from ATTENDEE's CN, falling back to the
 *                       mailto address); empty for inaccessible (free-busy-only) events
 * @property uid - the iCalendar UID property, identifying the same event across different
 *                 calendars/attendees (e.g. a meeting invite in both the organizer's and an
 *                 attendee's calendar); null if absent or inaccessible (free-busy-only events
 *                 never carry a UID)
 */
export interface CalDavEvent {
  summary: string | null;
  date: string;
  endDate: string;
  startTime: string | null;
  endTime: string | null;
  status: FreeBusyType;
  classification?: EventClassification;
  cancelled?: boolean;
  accessible: boolean;
  location?: string | null;
  description?: string | null;
  organizer?: string | null;
  attendees?: string[];
  uid?: string | null;
}

/**
 * Represents the display state of a single cell in the schedule grid.
 *
 * Ported from: CalDavView.SlotInfo (inner record)
 *
 * @property cssClass - the CSS class to apply to the cell
 * @property label - short text to display in the cell (may be null)
 * @property tooltip - tooltip text (may be null)
 * @property busy - whether this slot is considered (definitely) busy (used for "All Free"
 *                  calculation). Slots occupied only by tentative, free or cancelled events
 *                  are not busy.
 * @property tentative - whether this slot is occupied only by tentative events, i.e. it is
 *                  not busy but also not entirely free (optional, defaults to false)
 * @property eventKey - composite key identifying the event in this slot (used for merging adjacent slots)
 * @property events - the actual calendar events overlapping this slot (empty for free/summary slots),
 *                    kept so a click on the slot can show event details instead of creating a new one
 */
export interface SlotInfo {
  cssClass: string;
  label: string | null;
  tooltip: string | null;
  busy: boolean;
  tentative?: boolean;
  eventKey: string | null;
  events?: CalDavEvent[];
}

/**
 * Represents a single row in the schedule grid.
 *
 * Ported from: CalDavView.ScheduleRow (inner record)
 *
 * @property user - the user for this row, or null for the "All Free" summary row
 * @property slots - map of slot key (e.g. "0-07:00") to slot info
 */
export interface ScheduleRow {
  user: CalDavUser | null;
  slots: Record<string, SlotInfo>;
}

/**
 * Stores connection credentials for the CalDAV server.
 *
 * Ported from: implicit fields in CalDavView.java (connectedUrl, connectedUsername, connectedPassword)
 */
export interface ConnectionInfo {
  url: string;
  username: string;
  password: string;
  acceptInvalidCerts?: boolean;
}

/**
 * Represents a merged cell in the schedule grid, where consecutive slots
 * belonging to the same event are combined into a single table cell.
 *
 * @property key - slot key of the first cell in the merged group
 * @property colSpan - number of 5-minute slots this cell spans
 * @property slot - the SlotInfo to render (from the first slot)
 * @property isFirstSlotOfDay - whether this is the first slot of a new day
 * @property dayIdx - weekday index (0=Mon, ..., 4=Fri)
 * @property endsAtFullHour - whether the cell's right edge aligns with a full hour
 */
export interface MergedCell {
  key: string;
  colSpan: number;
  slot: SlotInfo;
  isFirstSlotOfDay: boolean;
  dayIdx: number;
  endsAtFullHour: boolean;
}

/**
 * Pairs an event with the calendar user (owner) it belongs to, for display
 * in the event details popup.
 */
export interface EventWithOwner {
  user: CalDavUser;
  event: CalDavEvent;
}

/**
 * Exception thrown when a CalDAV operation fails.
 *
 * Ported from: CalDavException.java
 */
export class CalDavError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "CalDavError";
  }
}

// ─── Calendar View Types ───────────────────────────────────────────────────

/**
 * A single owner of a (possibly shared) positioned event: the user whose
 * calendar it came from, plus their index in selectedUsers for color
 * assignment.
 */
export interface PositionedEventOwner {
  user: CalDavUser;
  userIndex: number;
}

/**
 * An event positioned for the classic calendar view.
 * Contains pixel-level layout information for absolute positioning
 * within a day column.
 *
 * When the same event (matched by iCal UID, or by date/time/summary as a
 * fallback) appears on more than one selected user's calendar, it is
 * collapsed into a single `PositionedEvent` whose `owners` lists every
 * matching user, so it renders once (with a striped color) instead of as
 * separate overlapping blocks.
 */
export interface PositionedEvent {
  /** The original event data (from the first owner encountered). */
  event: CalDavEvent;
  /** The user who owns this event. For shared events, the first owner. */
  user: CalDavUser;
  /** Index of the user in selectedUsers (for color assignment). For shared events, the first owner's index. */
  userIndex: number;
  /** Every user this event appears under. Length > 1 for shared events. */
  owners: PositionedEventOwner[];
  /** Top offset in pixels from the grid start (07:00). */
  top: number;
  /** Height in pixels. */
  height: number;
  /** Fraction (0..1) — left offset within the day column. */
  left: number;
  /** Fraction (0..1) — width within the day column. */
  width: number;
}
