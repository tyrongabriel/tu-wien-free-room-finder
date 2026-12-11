import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  InvalidRangeError,
  TissUpstreamError,
  classifyEvent,
  computeAvailability,
  extractViewState,
  getAvailability,
  getRooms,
  parseBuildingOptions,
  parseRoomRows,
  parseScheduleEvents,
  resetCaches,
  viennaToUtc,
} from "../server.js";

const fixture = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

function makeResponse(body, { contentType = "text/html", cookies = [] } = {}) {
  const headers = new Headers({ "Content-Type": contentType });
  for (const cookie of cookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(body, { status: 200, headers });
}

function makeRow(code, status = "Verfügbar") {
  return `<tr data-ri="0"><td><a href="/events/roomSchedule.xhtml?roomCode=${encodeURIComponent(code)}">${code} Room</a></td><td>10</td><td>Institute</td><td>Lokal</td><td>${status}</td><td>AA</td><td>Karlsplatz 13, 1040 Wien</td><td>${code}</td></tr>`;
}

function makeSelectPage() {
  return `<!doctype html>
    <html><head><title>Raum verwalten | TU Wien</title></head><body>
      <select name="filterForm:roomFilter:selectBuildingLb">
        <option value="">-- Alle --</option>
        <option value="AA">AA - Hauptgebäude</option>
      </select>
      <input type="hidden" name="jakarta.faces.ViewState" value="select-vs-1">
    </body></html>`;
}

function makeSearchResponse(rows) {
  return `<partial-response><changes>
    <update id="tableForm:roomTbl"><![CDATA[<table id="tableForm:roomTbl"><tbody>${rows.join("")}</tbody></table>]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[search-vs-2]]></update>
  </changes></partial-response>`;
}

function makePaginationResponse(rows) {
  return `<partial-response><changes>
    <update id="tableForm:roomTbl"><![CDATA[${rows.join("")}]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[page-vs-3]]></update>
  </changes></partial-response>`;
}

function makeRoomPage(code) {
  return `<!doctype html>
    <html><head><title>Raumbelegung - ${code} | TU Wien</title></head><body>
      <div id="calendarForm:schedule"></div>
      <input type="hidden" name="jakarta.faces.ViewState" value="room-vs-${code}">
    </body></html>`;
}

function makeScheduleResponse(events) {
  return `<partial-response><changes>
    <update id="calendarForm:schedule"><![CDATA[${JSON.stringify({ events })}]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[schedule-vs]]></update>
  </changes></partial-response>`;
}

class FakeTiss {
  constructor({ roomRows, paginationRows = [], schedules = {} } = {}) {
    this.roomRows =
      roomRows ??
      Array.from({ length: 30 }, (_, index) =>
        makeRow(`R${String(index).padStart(2, "0")}`),
      );
    this.paginationRows = paginationRows;
    this.schedules = schedules;
    this.calls = [];
    this.roomSequence = [];
  }

  async fetch(url, options = {}) {
    const parsed = new URL(url);
    const method = options.method || "GET";
    const body = options.body ? new URLSearchParams(options.body) : null;
    this.calls.push({ url: parsed, method, headers: options.headers || {}, body });

    if (parsed.pathname === "/events/selectRoom.xhtml") {
      if (method === "GET") {
        if (!parsed.searchParams.has("dswid")) {
          return makeResponse("<title>Loading...</title>", {
            cookies: ["JSESSIONID=fake-session"],
          });
        }
        return makeResponse(makeSelectPage(), { cookies: ["TISS_LANG=de"] });
      }

      const source = body?.get("jakarta.faces.source");
      if (source === "filterForm:roomFilter:searchButton") {
        return makeResponse(makeSearchResponse(this.roomRows), {
          contentType: "application/xml",
        });
      }
      if (source === "tableForm:roomTbl") {
        return makeResponse(makePaginationResponse(this.paginationRows), {
          contentType: "application/xml",
        });
      }
    }

    if (parsed.pathname === "/events/roomSchedule.xhtml") {
      const code = parsed.searchParams.get("roomCode");
      if (method === "GET") {
        this.roomSequence.push({ type: "get", code });
        if (!parsed.searchParams.has("dswid")) {
          return makeResponse("<title>Loading...</title>", {
            cookies: ["JSESSIONID=fake-session"],
          });
        }
        return makeResponse(makeRoomPage(code), { cookies: ["TISS_LANG=de"] });
      }

      const postedCode = body?.get("calendarForm:selectRoomLb");
      this.roomSequence.push({ type: "post", code: postedCode });
      return makeResponse(makeScheduleResponse(this.schedules[postedCode] || []), {
        contentType: "application/xml",
      });
    }

    return new Response("not found", { status: 404 });
  }
}

beforeEach(() => {
  resetCaches();
});

test("parseBuildingOptions decodes labels and skips empty values", () => {
  const buildings = parseBuildingOptions(fixture("select-room.html"));
  assert.deepEqual(buildings, [
    { code: "AA", name: "AA - Hauptgebäude (Karlsplatz 13)" },
    { code: "BB", name: "BB - Freihaus & Umgebung" },
  ]);
  assert.throws(() => parseBuildingOptions("<html></html>"), TissUpstreamError);
});

test("parseRoomRows extracts all columns, decodes room codes, and deduplicates", () => {
  const rooms = parseRoomRows(fixture("room-rows.xml"));
  assert.equal(rooms.length, 2);

  assert.deepEqual(rooms[0], {
    code: "ACEG01 HS",
    name: "ACEG01 HS & mehr",
    capacity: 120,
    institute: "Institut A",
    mode: "Lokal & zentral",
    status: "Verfügbar",
    buildingName: "AA - Hauptgebäude",
    address: "Karlsplatz 13, 1040 Wien",
    roomNumber: "ACEG01 HS",
  });

  assert.equal(rooms[1].code, "H8");
  assert.equal(rooms[1].capacity, 0);
  assert.equal(rooms[1].status, "Nicht mehr Verfügbar");

  assert.deepEqual(parseRoomRows(fixture("room-rows-empty.xml")), []);
  assert.deepEqual(
    parseRoomRows(
      '<update id="tableForm:roomTbl"><![CDATA[]]></update>',
    ),
    [],
  );
  assert.throws(() => parseRoomRows("<html></html>"), TissUpstreamError);
});

test("extractViewState reads hidden inputs and JSF updates", () => {
  assert.equal(extractViewState(fixture("schedule.xml")), "schedule-view-state");
  assert.equal(extractViewState(fixture("room-page.html")), "room-view-state");
  assert.equal(
    extractViewState(
      '<input value="reordered" name="jakarta.faces.ViewState" type="hidden">',
    ),
    "reordered",
  );
  assert.equal(extractViewState("<html></html>"), null);
});

test("parseScheduleEvents extracts the calendar update", () => {
  const events = parseScheduleEvents(fixture("schedule.xml"));
  assert.equal(events.length, 1);
  assert.equal(events[0].title, "Course");
  assert.equal(events[0].classNames, "event_course");

  assert.throws(
    () => parseScheduleEvents("<partial-response></partial-response>"),
    TissUpstreamError,
  );
  assert.throws(
    () =>
      parseScheduleEvents(
        '<update id="calendarForm:schedule"><![CDATA[{"events":null}]]></update>',
      ),
    TissUpstreamError,
  );
});

test("viennaToUtc handles CET, CEST, DST gaps, and repeated autumn times", () => {
  assert.equal(
    viennaToUtc("2026-12-02T13:00").toISOString(),
    "2026-12-02T12:00:00.000Z",
  );
  assert.equal(
    viennaToUtc("2026-07-01T13:00").toISOString(),
    "2026-07-01T11:00:00.000Z",
  );
  assert.equal(
    viennaToUtc("2026-12-02T00:00").toISOString(),
    "2026-12-01T23:00:00.000Z",
  );
  assert.equal(
    viennaToUtc("2026-10-25T02:30").toISOString(),
    "2026-10-25T00:30:00.000Z",
  );

  assert.throws(() => viennaToUtc("2026-03-29T02:30"), InvalidRangeError);
  assert.throws(() => viennaToUtc("2026-02-30T13:00"), InvalidRangeError);
  assert.throws(() => viennaToUtc("2026-12-02T24:00"), InvalidRangeError);
  assert.throws(() => viennaToUtc("2026-12-02 13:00"), InvalidRangeError);
});

test("classifyEvent applies roomTUlearn, online, holiday, and blocking precedence", () => {
  assert.equal(classifyEvent({ classNames: "event_course" }), "blocking");
  assert.equal(classifyEvent({ classNames: "event_room_tu_learn" }), "roomTuLearn");
  assert.equal(
    classifyEvent({ classNames: "event_room_tu_learn no_attendance" }),
    "roomTuLearn",
  );
  assert.equal(classifyEvent({ title: "roomTUlearn", classNames: "" }), "roomTuLearn");
  assert.equal(
    classifyEvent({ classNames: "event_room_tu_learn event_course" }),
    "blocking",
  );
  assert.equal(
    classifyEvent({ classNames: "event_room_tu_learn unknown" }),
    "blocking",
  );
  assert.equal(classifyEvent({ classNames: "no_attendance" }), "online");
  assert.equal(classifyEvent({ classNames: "holiday" }), "holiday");
  assert.equal(classifyEvent({ classNames: "holiday event_course" }), "blocking");
  assert.equal(classifyEvent({ classNames: "unknown" }), "blocking");
});

test("computeAvailability handles overlap, roomTUlearn coverage, and bad times", () => {
  const start = new Date("2026-12-02T12:00:00.000Z");
  const end = new Date("2026-12-02T16:00:00.000Z");
  const event = (classNames, eventStart, eventEnd, title = "Event") => ({
    title,
    classNames,
    start: eventStart,
    end: eventEnd,
    allDay: false,
  });

  assert.equal(computeAvailability([], start, end).blockingEvents.length, 0);
  assert.equal(
    computeAvailability(
      [event("event_course", "2026-12-02T13:00:00+01:00", "2026-12-02T15:00:00+01:00")],
      start,
      end,
    ).blockingEvents.length,
    1,
  );
  assert.equal(
    computeAvailability(
      [event("event_course", "2026-12-02T11:00:00+01:00", "2026-12-02T13:00:00+01:00")],
      start,
      end,
    ).blockingEvents.length,
    0,
  );
  assert.equal(
    computeAvailability(
      [event("event_course", "2026-12-02T17:00:00+01:00", "2026-12-02T19:00:00+01:00")],
      start,
      end,
    ).blockingEvents.length,
    0,
  );
  assert.equal(
    computeAvailability(
      [event("holiday", "2026-12-02T00:00:00+01:00", "2026-12-02T23:59:59+01:00")],
      start,
      end,
    ).blockingEvents.length,
    0,
  );
  assert.equal(
    computeAvailability(
      [event("no_attendance", "2026-12-02T13:00:00+01:00", "2026-12-02T15:00:00+01:00")],
      start,
      end,
    ).blockingEvents.length,
    0,
  );

  const full = computeAvailability(
    [
      event(
        "event_room_tu_learn",
        "2026-12-02T08:00:00+01:00",
        "2026-12-02T21:00:00+01:00",
        "roomTUlearn",
      ),
    ],
    start,
    end,
  );
  assert.equal(full.roomTuLearn, true);
  assert.equal(full.roomTuLearnSlots.length, 1);

  const partial = computeAvailability(
    [
      event(
        "event_room_tu_learn",
        "2026-12-02T08:00:00+01:00",
        "2026-12-02T14:00:00+01:00",
        "roomTUlearn",
      ),
    ],
    start,
    end,
  );
  assert.equal(partial.roomTuLearn, false);
  assert.equal(partial.blockingEvents.length, 0);

  assert.equal(
    computeAvailability(
      [
        event(
          "event_room_tu_learn event_course",
          "2026-12-02T08:00:00+01:00",
          "2026-12-02T21:00:00+01:00",
        ),
      ],
      start,
      end,
    ).blockingEvents.length,
    1,
  );

  assert.equal(
    computeAvailability(
      [event("event_course", "not-a-time", "also-not-a-time")],
      start,
      end,
    ).blockingEvents.length,
    1,
  );
});

test("getRooms bootstraps, reuses cookies, and paginates with jakarta.faces fields", async () => {
  const fake = new FakeTiss({
    roomRows: Array.from({ length: 30 }, (_, index) =>
      makeRow(`R${String(index).padStart(2, "0")}`),
    ),
    paginationRows: [makeRow("R30")],
  });

  const rooms = await getRooms("AA", {
    fetchImpl: (url, options) => fake.fetch(url, options),
    minIntervalMs: 0,
  });

  assert.equal(rooms.length, 31);
  assert.equal(rooms[0].code, "R00");
  assert.equal(rooms[30].code, "R30");

  const selectCalls = fake.calls.filter(
    (call) => call.url.pathname === "/events/selectRoom.xhtml",
  );
  assert.equal(selectCalls[0].method, "GET");
  assert.equal(selectCalls[0].url.searchParams.has("dswid"), false);
  assert.equal("Cookie" in selectCalls[0].headers, false);

  assert.equal(selectCalls[1].method, "GET");
  const dswid = selectCalls[1].url.searchParams.get("dswid");
  const dsrid = selectCalls[1].url.searchParams.get("dsrid");
  assert.ok(dswid);
  assert.ok(dsrid);
  assert.match(selectCalls[1].headers.Cookie, /JSESSIONID=fake-session/);
  assert.match(
    selectCalls[1].headers.Cookie,
    new RegExp(`dsrwid-${dsrid}=${dswid}`),
  );

  const posts = selectCalls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.get("jakarta.faces.ViewState"), "select-vs-1");
  assert.equal(posts[0].body.get("jakarta.faces.ClientWindow"), dswid);
  assert.equal(posts[0].body.get("filterForm:roomFilter:selectBuildingLb"), "AA");
  assert.equal(posts[0].body.has("javax.faces.ViewState"), false);
  assert.equal(posts[0].body.has("javax.faces.ClientWindow"), false);
  assert.match(posts[0].headers.Cookie, /TISS_LANG=de/);

  assert.equal(posts[1].body.get("tableForm:roomTbl_first"), "30");
  assert.equal(posts[1].body.get("tableForm:roomTbl_rows"), "30");
  assert.equal(posts[1].body.get("jakarta.faces.ViewState"), "search-vs-2");
});

test("getRooms treats an empty pagination update as end-of-data", async () => {
  const fake = new FakeTiss({
    roomRows: Array.from({ length: 30 }, (_, index) =>
      makeRow(`R${String(index).padStart(2, "0")}`),
    ),
    paginationRows: [],
  });

  const rooms = await getRooms("AA", {
    fetchImpl: (url, options) => fake.fetch(url, options),
    minIntervalMs: 0,
  });

  assert.equal(rooms.length, 30);
  const posts = fake.calls.filter(
    (call) =>
      call.url.pathname === "/events/selectRoom.xhtml" && call.method === "POST",
  );
  assert.equal(posts.length, 2);
});

test("getAvailability retries a failed room check in a fresh session", async () => {
  const fake = new FakeTiss({
    roomRows: [makeRow("FLAKY")],
    schedules: { FLAKY: [] },
  });
  let schedulePosts = 0;

  const fetchImpl = (url, options) => {
    const parsed = new URL(url);
    if (
      parsed.pathname === "/events/roomSchedule.xhtml" &&
      (options.method || "GET") === "POST"
    ) {
      schedulePosts += 1;
      if (schedulePosts <= 2) {
        return new Response("upstream failure", { status: 500 });
      }
    }
    return fake.fetch(url, options);
  };

  const result = await getAvailability(
    {
      building: "AA",
      start: "2026-12-02T13:00",
      end: "2026-12-02T17:00",
    },
    { fetchImpl, minIntervalMs: 0 },
  );

  assert.equal(schedulePosts, 3);
  assert.deepEqual(
    result.rooms.map((room) => room.code),
    ["FLAKY"],
  );
  assert.equal(result.stats.failed, 0);
});

test("getAvailability reports rooms that fail twice", async () => {
  const fake = new FakeTiss({
    roomRows: [makeRow("BAD")],
    schedules: { BAD: [] },
  });

  const fetchImpl = (url, options) => {
    const parsed = new URL(url);
    if (
      parsed.pathname === "/events/roomSchedule.xhtml" &&
      (options.method || "GET") === "POST"
    ) {
      return new Response("upstream failure", { status: 500 });
    }
    return fake.fetch(url, options);
  };

  const result = await getAvailability(
    {
      building: "AA",
      start: "2026-12-02T13:00",
      end: "2026-12-02T17:00",
    },
    { fetchImpl, minIntervalMs: 0 },
  );

  assert.deepEqual(result.rooms, []);
  assert.equal(result.stats.failed, 1);
  assert.equal(result.failures[0].code, "BAD");
  assert.match(result.failures[0].message, /HTTP 500/);
});

test("getAvailability stops retrying and opens a cooldown on HTTP 429", async () => {
  const fake = new FakeTiss({
    roomRows: [makeRow("LIMITED")],
    schedules: { LIMITED: [] },
  });
  let schedulePosts = 0;

  const fetchImpl = (url, options) => {
    const parsed = new URL(url);
    if (
      parsed.pathname === "/events/roomSchedule.xhtml" &&
      (options.method || "GET") === "POST"
    ) {
      schedulePosts += 1;
      return new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "120" },
      });
    }
    return fake.fetch(url, options);
  };

  const query = {
    building: "AA",
    start: "2026-12-02T13:00",
    end: "2026-12-02T17:00",
  };

  const first = await getAvailability(query, { fetchImpl, minIntervalMs: 0 });
  assert.equal(schedulePosts, 1);
  assert.deepEqual(first.rooms, []);
  assert.equal(first.stats.failed, 1);
  assert.equal(first.failures[0].code, "LIMITED");
  assert.match(first.failures[0].message, /429/);

  const second = await getAvailability(query, { fetchImpl, minIntervalMs: 0 });
  assert.equal(schedulePosts, 1, "cooldown must prevent another TISS request");
  assert.equal(second.stats.failed, 1);
});

test("getAvailability does not retry permanent HTTP 4xx room failures", async () => {
  const fake = new FakeTiss({
    roomRows: [makeRow("FORBIDDEN")],
    schedules: { FORBIDDEN: [] },
  });
  let schedulePosts = 0;

  const fetchImpl = (url, options) => {
    const parsed = new URL(url);
    if (
      parsed.pathname === "/events/roomSchedule.xhtml" &&
      (options.method || "GET") === "POST"
    ) {
      schedulePosts += 1;
      return new Response("forbidden", { status: 403 });
    }
    return fake.fetch(url, options);
  };

  const result = await getAvailability(
    {
      building: "AA",
      start: "2026-12-02T13:00",
      end: "2026-12-02T17:00",
    },
    { fetchImpl, minIntervalMs: 0 },
  );

  assert.equal(schedulePosts, 1);
  assert.deepEqual(result.rooms, []);
  assert.equal(result.stats.failed, 1);
  assert.match(result.failures[0].message, /HTTP 403/);
});

test("getAvailability checks each room with GET before POST and classifies results", async () => {
  const previousWorkers = process.env.TISS_WORKERS;
  process.env.TISS_WORKERS = "1";

  try {
    const fake = new FakeTiss({
      roomRows: [makeRow("FREE"), makeRow("BUSY"), makeRow("TULEARN")],
      schedules: {
        FREE: [],
        BUSY: [
          {
            title: "Course",
            start: "2026-12-02T13:00:00+01:00",
            end: "2026-12-02T15:00:00+01:00",
            allDay: false,
            classNames: "event_course",
          },
        ],
        TULEARN: [
          {
            title: "roomTUlearn",
            start: "2026-12-02T08:00:00+01:00",
            end: "2026-12-02T21:00:00+01:00",
            allDay: false,
            classNames: "event_room_tu_learn",
          },
        ],
      },
    });

    const result = await getAvailability(
      {
        building: "AA",
        start: "2026-12-02T13:00",
        end: "2026-12-02T17:00",
      },
      { fetchImpl: (url, options) => fake.fetch(url, options), minIntervalMs: 0 },
    );

    assert.deepEqual(
      result.rooms.map((room) => room.code),
      ["FREE", "TULEARN"],
    );
    assert.deepEqual(result.stats, {
      total: 3,
      active: 3,
      checked: 3,
      available: 2,
      failed: 0,
    });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.building, { code: "AA", name: "AA - Hauptgebäude" });
    assert.deepEqual(result.range, {
      start: "2026-12-02T13:00",
      end: "2026-12-02T17:00",
      timeZone: "Europe/Vienna",
      startUtc: "2026-12-02T12:00:00.000Z",
      endUtc: "2026-12-02T16:00:00.000Z",
    });

    const tuLearn = result.rooms.find((room) => room.code === "TULEARN");
    assert.equal(tuLearn.kind, "roomTUlearn");
    assert.deepEqual(tuLearn.roomTuLearnSlots, [
      {
        start: "2026-12-02T07:00:00.000Z",
        end: "2026-12-02T20:00:00.000Z",
      },
    ]);
    assert.equal(
      result.rooms.find((room) => room.code === "FREE").kind,
      "unoccupied",
    );

    for (const code of ["FREE", "BUSY", "TULEARN"]) {
      const sequence = fake.roomSequence.filter((entry) => entry.code === code);
      const firstGet = sequence.findIndex((entry) => entry.type === "get");
      const firstPost = sequence.findIndex((entry) => entry.type === "post");
      assert.ok(firstGet >= 0);
      assert.ok(firstPost > firstGet);

      const postCall = fake.calls.find(
        (call) =>
          call.url.pathname === "/events/roomSchedule.xhtml" &&
          call.method === "POST" &&
          call.body.get("calendarForm:selectRoomLb") === code,
      );
      assert.ok(postCall);
      assert.equal(postCall.body.get("calendarForm:scheduleDate_input"), "02.12.2026");
      assert.equal(
        postCall.body.get("calendarForm:schedule_start"),
        "2026-12-02T12:00:00.000Z",
      );
      assert.equal(
        postCall.body.get("calendarForm:schedule_end"),
        "2026-12-02T16:00:00.000Z",
      );
      assert.equal(postCall.body.get("calendarForm:selectBuildingLb"), "AA");
      assert.equal(postCall.body.has("javax.faces.ViewState"), false);
    }

    assert.equal(
      fake.roomSequence.filter((entry) => entry.type === "get").length,
      4,
      "one bootstrap GET pair plus one GET for each subsequent room",
    );
  } finally {
    if (previousWorkers === undefined) {
      delete process.env.TISS_WORKERS;
    } else {
      process.env.TISS_WORKERS = previousWorkers;
    }
  }
});
