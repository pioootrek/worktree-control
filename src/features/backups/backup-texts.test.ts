import { expect, it } from "vitest";

import { copyAge } from "./backup-texts";

/** A local time in December 2026, as the calendar of the reader has it. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
const age = (locale: "en" | "pl", taken: Date, now: Date) => copyAge(locale, taken.toISOString(), now.getTime());

it("counts the days of a copy by the calendar and not by 24 hours", () => {
  const saturday = at(26, 14, 43);
  expect(age("pl", at(26, 12, 43), saturday)).toBe("2 godziny temu");
  expect(age("pl", at(25, 18, 43), saturday)).toBe("20 godzin temu");
  expect(age("pl", at(25, 12, 43), saturday)).toBe("wczoraj");
  // 44 and 68 hours ago, but two and three days back.
  expect(age("pl", at(24, 18, 43), saturday)).toBe("przedwczoraj");
  expect(age("en", at(24, 18, 43), saturday)).toBe("2 days ago");
  expect(age("pl", at(23, 18, 43), saturday)).toBe("3 dni temu");
});

it("does so late in the evening and just after midnight too", () => {
  const late = at(26, 23, 50);
  expect(age("en", at(25, 0, 5), late)).toBe("yesterday");
  expect(age("en", at(24, 23, 55), late)).toBe("2 days ago");
  expect(age("en", at(25, 23, 55), late)).toBe("23 hours ago");
  expect(age("en", at(25, 23, 55), at(27, 0, 5))).toBe("2 days ago");
});
