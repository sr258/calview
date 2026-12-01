import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  setDisplayTimeZone,
  wallClockToUtc,
  utcToWallClock,
  icalDateTimeToUtc,
  utcToICalDateTime,
  resolveTimeZoneId,
} from "./timezone.js";
import { parseICalendarData, parseFreeBusyResponse, expandRRule } from "./ical-parser.js";
import { localMidnightAsUtcString } from "./caldav-client.js";

const wc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  ({ year: y, month: mo, day: d, hour: h, minute: mi, second: s });

function vcalendar(...lines: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");
}

describe("time zone conversion", () => {
  it("converts wall-clock time to UTC in winter and summer", () => {
    expect(new Date(wallClockToUtc(wc(2025, 2, 10, 10), "Europe/Berlin")).toISOString())
      .toBe("2025-02-10T09:00:00.000Z");
    expect(new Date(wallClockToUtc(wc(2025, 7, 10, 10), "Europe/Berlin")).toISOString())
      .toBe("2025-07-10T08:00:00.000Z");
    expect(new Date(wallClockToUtc(wc(2025, 2, 10, 10), "America/New_York")).toISOString())
      .toBe("2025-02-10T15:00:00.000Z");
  });

  it("round-trips UTC to wall-clock", () => {
    expect(utcToWallClock(Date.UTC(2025, 6, 10, 8), "Europe/Berlin")).toEqual(wc(2025, 7, 10, 10));
  });

  it("shifts non-existent times in the spring-forward gap forward", () => {
    // 2025-03-30 02:30 does not exist in Berlin → 03:30 CEST = 01:30Z
    expect(new Date(wallClockToUtc(wc(2025, 3, 30, 2, 30), "Europe/Berlin")).toISOString())
      .toBe("2025-03-30T01:30:00.000Z");
  });

  it("resolves ambiguous fall-back times to the earlier instant", () => {
    // 2025-10-26 02:30 occurs twice in Berlin; first one is CEST = 00:30Z
    expect(new Date(wallClockToUtc(wc(2025, 10, 26, 2, 30), "Europe/Berlin")).toISOString())
      .toBe("2025-10-26T00:30:00.000Z");
  });

  it("converts iCal values", () => {
    expect(icalDateTimeToUtc("20250210T090000Z", "Europe/Berlin")).toBe(Date.UTC(2025, 1, 10, 9));
    expect(icalDateTimeToUtc("20250210T100000", "Europe/Berlin")).toBe(Date.UTC(2025, 1, 10, 9));
    expect(icalDateTimeToUtc("20250210", "Europe/Berlin")).toBeNull();
    expect(utcToICalDateTime(Date.UTC(2025, 1, 10, 9), "Europe/Berlin")).toBe("20250210T100000");
  });
});

describe("resolveTimeZoneId", () => {
  it("accepts IANA names", () => {
    expect(resolveTimeZoneId("Europe/Berlin")).toBe("Europe/Berlin");
  });
  it("strips vendor prefixes", () => {
    expect(resolveTimeZoneId("/mozilla.org/20050126_1/Europe/Berlin")).toBe("Europe/Berlin");
    expect(resolveTimeZoneId("/freeassociation.sourceforge.net/Tzfile/Europe/Vienna")).toBe("Europe/Vienna");
  });
  it("maps Windows names", () => {
    expect(resolveTimeZoneId("W. Europe Standard Time")).toBe("Europe/Berlin");
    expect(resolveTimeZoneId("\"Eastern Standard Time\"")).toBe("America/New_York");
  });
  it("maps Outlook display names", () => {
    expect(resolveTimeZoneId("(UTC+01:00) Amsterdam, Berlin, Bern, Rom, Stockholm, Wien"))
      .toBe("Europe/Berlin");
  });
  it("uses X-LIC-LOCATION as a hint", () => {
    expect(resolveTimeZoneId("Custom Zone 1", "Europe/Berlin")).toBe("Europe/Berlin");
  });
  it("returns null for unknown TZIDs", () => {
    expect(resolveTimeZoneId("Totally Unknown Zone")).toBeNull();
  });
});

describe("parsing with display time zone Europe/Berlin", () => {
  beforeEach(() => setDisplayTimeZone("Europe/Berlin"));
  afterEach(() => setDisplayTimeZone("UTC"));

  it("converts UTC event times to local time", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT", "SUMMARY:Meeting",
      "DTSTART:20250210T090000Z", "DTEND:20250210T100000Z",
      "END:VEVENT",
    ), true);
    expect(events[0].date).toBe("2025-02-10");
    expect(events[0].startTime).toBe("10:00");
    expect(events[0].endTime).toBe("11:00");
  });

  it("converts UTC event times in summer (CEST)", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT", "DTSTART:20250710T090000Z", "DTEND:20250710T100000Z", "END:VEVENT",
    ), true);
    expect(events[0].startTime).toBe("11:00");
    expect(events[0].endTime).toBe("12:00");
  });

  it("keeps times with a matching TZID unchanged", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT",
      "DTSTART;TZID=Europe/Berlin:20250210T100000",
      "DTEND;TZID=Europe/Berlin:20250210T110000",
      "END:VEVENT",
    ), true);
    expect(events[0].startTime).toBe("10:00");
    expect(events[0].endTime).toBe("11:00");
  });

  it("converts times from a foreign TZID", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT",
      "DTSTART;TZID=America/New_York:20250210T090000",
      "DTEND;TZID=America/New_York:20250210T100000",
      "END:VEVENT",
    ), true);
    expect(events[0].startTime).toBe("15:00");
    expect(events[0].endTime).toBe("16:00");
  });

  it("handles quoted Outlook TZIDs containing colons", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT",
      "DTSTART;TZID=\"(UTC+01:00) Amsterdam, Berlin, Bern, Rom, Stockholm, Wien\":20250210T100000",
      "DTEND;TZID=\"(UTC+01:00) Amsterdam, Berlin, Bern, Rom, Stockholm, Wien\":20250210T110000",
      "END:VEVENT",
    ), true);
    expect(events[0].date).toBe("2025-02-10");
    expect(events[0].startTime).toBe("10:00");
  });

  it("moves events across midnight into the correct day", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT", "DTSTART:20250209T233000Z", "DTEND:20250210T003000Z", "END:VEVENT",
    ), true);
    expect(events[0].date).toBe("2025-02-10");
    expect(events[0].endDate).toBe("2025-02-10");
    expect(events[0].startTime).toBe("00:30");
    expect(events[0].endTime).toBe("01:30");
  });

  it("keeps floating times and all-day events unchanged", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT", "DTSTART:20250210T100000", "DTEND:20250210T110000", "END:VEVENT",
      "BEGIN:VEVENT", "DTSTART;VALUE=DATE:20250211", "DTEND;VALUE=DATE:20250212", "END:VEVENT",
    ), true);
    expect(events[0].startTime).toBe("10:00");
    expect(events[1].date).toBe("2025-02-11");
    expect(events[1].endDate).toBe("2025-02-11");
    expect(events[1].startTime).toBeNull();
  });

  it("applies DURATION as absolute time", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT", "DTSTART:20250210T090000Z", "DURATION:PT90M", "END:VEVENT",
    ), true);
    expect(events[0].startTime).toBe("10:00");
    expect(events[0].endTime).toBe("11:30");
  });

  it("keeps the local time of zoned recurring events across DST", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT",
      "DTSTART;TZID=Europe/Berlin:20250303T100000",
      "DTEND;TZID=Europe/Berlin:20250303T110000",
      "RRULE:FREQ=WEEKLY",
      "END:VEVENT",
    ), true, "2025-03-31", "2025-04-07");
    expect(events).toHaveLength(1);
    expect(events[0].date).toBe("2025-03-31");
    expect(events[0].startTime).toBe("10:00");
    expect(events[0].endTime).toBe("11:00");
  });

  it("shifts the local time of UTC recurring events across DST", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT",
      "DTSTART:20250303T090000Z",
      "DTEND:20250303T100000Z",
      "RRULE:FREQ=WEEKLY",
      "END:VEVENT",
    ), true, "2025-03-31", "2025-04-07");
    expect(events).toHaveLength(1);
    expect(events[0].startTime).toBe("11:00");
  });

  it("expands recurring events of a foreign zone onto the correct local day", () => {
    // Tuesday 18:00 in New York is Wednesday 00:00 in Berlin
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT",
      "DTSTART;TZID=America/New_York:20250204T180000",
      "DTEND;TZID=America/New_York:20250204T190000",
      "RRULE:FREQ=WEEKLY;BYDAY=TU",
      "END:VEVENT",
    ), true, "2025-02-10", "2025-02-17");
    expect(events).toHaveLength(1);
    expect(events[0].date).toBe("2025-02-12");
    expect(events[0].startTime).toBe("00:00");
    expect(events[0].endTime).toBe("01:00");
  });

  it("matches UTC EXDATEs against zoned occurrences", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT",
      "DTSTART;TZID=Europe/Berlin:20250210T100000",
      "DTEND;TZID=Europe/Berlin:20250210T110000",
      "RRULE:FREQ=DAILY;COUNT=3",
      "EXDATE:20250211T090000Z",
      "END:VEVENT",
    ), true, "2025-02-10", "2025-02-17");
    expect(events.map((e) => e.date)).toEqual(["2025-02-10", "2025-02-12"]);
  });

  it("replaces occurrences by overrides with a zoned RECURRENCE-ID", () => {
    const events = parseICalendarData(vcalendar(
      "BEGIN:VEVENT", "UID:a", "SUMMARY:Serie",
      "DTSTART;TZID=Europe/Berlin:20250210T100000",
      "DTEND;TZID=Europe/Berlin:20250210T110000",
      "RRULE:FREQ=DAILY;COUNT=2",
      "END:VEVENT",
      "BEGIN:VEVENT", "UID:a", "SUMMARY:Verschoben",
      "RECURRENCE-ID:20250211T090000Z",
      "DTSTART;TZID=Europe/Berlin:20250211T140000",
      "DTEND;TZID=Europe/Berlin:20250211T150000",
      "END:VEVENT",
    ), true, "2025-02-10", "2025-02-17");
    expect(events).toHaveLength(2);
    const moved = events.find((e) => e.summary === "Verschoben")!;
    expect(moved.startTime).toBe("14:00");
  });

  it("honours UTC UNTIL for zoned recurring events", () => {
    const occurrences = expandRRule(
      "20250210T100000",
      "FREQ=DAILY;UNTIL=20250211T090000Z",
      new Set(),
      "2025-02-10",
      "2025-02-17",
      "Europe/Berlin"
    );
    expect(occurrences).toEqual(["20250210T100000", "20250211T100000"]);
  });

  it("converts free-busy periods to local time", () => {
    const events = parseFreeBusyResponse(vcalendar(
      "BEGIN:VFREEBUSY",
      "FREEBUSY;FBTYPE=BUSY:20250210T090000Z/20250210T100000Z,20250710T090000Z/PT1H",
      "END:VFREEBUSY",
    ));
    expect(events[0].startTime).toBe("10:00");
    expect(events[0].endTime).toBe("11:00");
    expect(events[1].startTime).toBe("11:00");
    expect(events[1].endTime).toBe("12:00");
  });

  it("computes the query range from local midnight", () => {
    expect(localMidnightAsUtcString("2025-02-10")).toBe("20250209T230000Z");
    expect(localMidnightAsUtcString("2025-07-07")).toBe("20250706T220000Z");
  });
});
