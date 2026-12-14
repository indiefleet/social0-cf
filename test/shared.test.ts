import { describe, expect, it } from "vitest";
import { fromDateTimeLocal, isValidTimeZone, parseScheduleTime, toDateTimeLocal, wallClockToEpoch } from "../src/shared/time";
import { countChars, DEFAULT_IMAGE_CAP, imageByteCap } from "../src/shared/limits";

const utc = (s: string) => Date.parse(s);

describe("wall clock <-> instant", () => {
  it("round-trips datetime-local values in a zone", () => {
    for (const tz of ["UTC", "Europe/Berlin", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Chatham"]) {
      for (const v of ["2030-01-15T09:00", "2030-07-01T23:59", "2030-12-31T00:00"]) expect(toDateTimeLocal(fromDateTimeLocal(v, tz), tz), `${tz} ${v}`).toBe(v);
    }
  });
  it("converts known instants", () => {
    expect(fromDateTimeLocal("2030-07-01T09:00", "America/New_York")).toBe(utc("2030-07-01T13:00:00Z"));
    expect(fromDateTimeLocal("2030-01-15T09:00", "Asia/Kolkata")).toBe(utc("2030-01-15T03:30:00Z"));
    expect(toDateTimeLocal(utc("2030-01-01T00:00:00Z"), "America/Los_Angeles")).toBe("2029-12-31T16:00");
  });
  it("moves a time skipped by spring-forward later by the gap", () => {
    // New York skips 02:00-03:00 on 2030-03-10.
    expect(fromDateTimeLocal("2030-03-10T02:30", "America/New_York")).toBe(utc("2030-03-10T07:30:00Z"));
    expect(toDateTimeLocal(fromDateTimeLocal("2030-03-10T02:30", "America/New_York"), "America/New_York")).toBe("2030-03-10T03:30");
  });
  it("picks the earlier instant for a time repeated by fall-back", () => {
    // New York repeats 01:00-02:00 on 2030-11-03.
    expect(fromDateTimeLocal("2030-11-03T01:30", "America/New_York")).toBe(utc("2030-11-03T05:30:00Z"));
    expect(fromDateTimeLocal("2030-11-03T00:30", "America/New_York")).toBe(utc("2030-11-03T04:30:00Z"));
    expect(fromDateTimeLocal("2030-11-03T02:30", "America/New_York")).toBe(utc("2030-11-03T07:30:00Z"));
  });
  it("rejects impossible dates and malformed input", () => {
    expect(fromDateTimeLocal("2030-02-30T09:00", "UTC")).toBeNaN();
    expect(fromDateTimeLocal("2030-01-01T24:00", "UTC")).toBeNaN();
    expect(fromDateTimeLocal("", "UTC")).toBeNaN();
    expect(wallClockToEpoch({ year: 2030, month: 13, day: 1, hour: 0, minute: 0 }, "UTC")).toBeNaN();
  });
  it("validates zone names", () => {
    expect(isValidTimeZone("Europe/Berlin")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

describe("parseScheduleTime (the /v1 scheduledAt rules)", () => {
  const tz = "Europe/Berlin";
  it("keeps Z and offsets exact", () => {
    expect(parseScheduleTime("2030-07-01T09:00:00Z", tz)).toBe(utc("2030-07-01T09:00:00Z"));
    expect(parseScheduleTime("2030-07-01T09:00:00.250Z", tz)).toBe(utc("2030-07-01T09:00:00.250Z"));
    expect(parseScheduleTime("2030-07-01T09:00:00+05:30", tz)).toBe(utc("2030-07-01T03:30:00Z"));
    expect(parseScheduleTime("2030-07-01T09:00-0800", tz)).toBe(utc("2030-07-01T17:00:00Z"));
    expect(parseScheduleTime("2030-07-01T09:00:00+02", tz)).toBe(utc("2030-07-01T07:00:00Z"));
  });
  it("reads wall clocks and the CLI's +default in the given zone", () => {
    expect(parseScheduleTime("2030-07-01T09:00:00+default", tz)).toBe(utc("2030-07-01T07:00:00Z"));
    expect(parseScheduleTime("2030-07-01T09:00:00", tz)).toBe(utc("2030-07-01T07:00:00Z"));
    expect(parseScheduleTime("2030-07-01 09:00", tz)).toBe(utc("2030-07-01T07:00:00Z"));
  });
  it("rejects what isn't an ISO date-time", () => {
    for (const bad of ["tomorrow 9am", "2030-07-01", "07/01/2030 09:00", "2030-07-01T09:00:00+25:00", "2030-02-30T09:00:00Z", "1893456000000"])
      expect(parseScheduleTime(bad, tz), bad).toBeNaN();
  });
});

describe("composer limits", () => {
  it("counts graphemes like the Worker, not code points", () => {
    expect(countChars("hello")).toBe(5);
    expect(countChars("👨‍👩‍👧‍👦")).toBe(1);
    expect(countChars("🇩🇪")).toBe(1);
    expect(countChars("é")).toBe(1); // e + combining accent
  });
  it("uses the strictest image cap among the selected platforms", () => {
    expect(imageByteCap([], "image/jpeg")).toBe(DEFAULT_IMAGE_CAP);
    expect(imageByteCap(["linkedin"], "image/jpeg")).toBe(DEFAULT_IMAGE_CAP);
    expect(imageByteCap(["x"], "image/jpeg")).toBe(5 * 1024 * 1024);
    expect(imageByteCap(["x"], "image/gif")).toBe(DEFAULT_IMAGE_CAP);
    expect(imageByteCap(["x", "bluesky"], "image/png")).toBe(2_000_000);
  });
});
