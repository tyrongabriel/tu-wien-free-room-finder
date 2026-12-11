package tiss

import (
	"testing"
	"time"

	_ "time/tzdata"
)

const selectRoomFixture = `<!doctype html>
<html lang="de">
  <head>
    <meta charset="utf-8">
    <title>Raum verwalten | TU Wien</title>
  </head>
  <body>
    <form id="filterForm">
      <select id="filterForm:roomFilter:selectBuildingLb" name="filterForm:roomFilter:selectBuildingLb">
        <option value="">-- Alle --</option>
        <option value="AA">AA - Hauptgebäude (Karlsplatz 13)</option>
        <option value="BB">BB - Freihaus &amp; Umgebung</option>
      </select>
      <input type="hidden" name="jakarta.faces.ViewState" value="select-view-state">
    </form>
  </body>
</html>`

const roomRowsFixture = `<?xml version="1.0" encoding="UTF-8"?>
<partial-response>
  <changes>
    <update id="tableForm:roomTbl"><![CDATA[
      <table id="tableForm:roomTbl">
        <tbody>
          <tr data-ri="0">
            <td><a href="/events/roomSchedule.xhtml?roomCode=ACEG01+HS&amp;foo=1">ACEG01 HS &amp; mehr</a></td>
            <td>120</td>
            <td>Institut A</td>
            <td>Lokal &amp; zentral</td>
            <td>Verfügbar</td>
            <td>AA - Hauptgebäude</td>
            <td>Karlsplatz 13, 1040 Wien</td>
            <td>ACEG01 HS</td>
          </tr>
          <tr data-ri="1">
            <td><a href="/events/roomSchedule.xhtml?roomCode=H8">H8</a></td>
            <td></td>
            <td>Institut B</td>
            <td>Zentral</td>
            <td>Nicht mehr Verfügbar</td>
            <td>AA - Hauptgebäude</td>
            <td>Karlsplatz 13, 1040 Wien</td>
            <td>H8</td>
          </tr>
          <tr data-ri="2">
            <td><a href="/events/roomSchedule.xhtml?roomCode=ACEG01+HS">Duplicate row</a></td>
            <td>999</td>
            <td>Duplicate</td>
            <td>Duplicate</td>
            <td>Verfügbar</td>
            <td>AA</td>
            <td>Duplicate</td>
            <td>ACEG01 HS</td>
          </tr>
        </tbody>
      </table>
    ]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[rows-view-state]]></update>
  </changes>
</partial-response>`

const roomRowsEmptyFixture = `<?xml version="1.0" encoding="UTF-8"?>
<partial-response>
  <changes>
    <update id="tableForm:roomTbl"><![CDATA[
      <table id="tableForm:roomTbl"><tbody></tbody></table>
    ]]></update>
  </changes>
</partial-response>`

const scheduleFixture = `<?xml version="1.0" encoding="UTF-8"?>
<partial-response>
  <changes>
    <update id="calendarForm:schedule"><![CDATA[{"events":[{"title":"Course","start":"2026-12-02T13:00:00+01:00","end":"2026-12-02T15:00:00+01:00","allDay":false,"classNames":"event_course"}]}]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[schedule-view-state]]></update>
  </changes>
</partial-response>`

const roomPageFixture = `<!doctype html>
<html lang="de">
  <head>
    <meta charset="utf-8">
    <title>Raumbelegung - ACEG01 HS | TU Wien</title>
  </head>
  <body>
    <form id="calendarForm">
      <div id="calendarForm:schedule"></div>
      <input type="hidden" name="jakarta.faces.ViewState" value="room-view-state">
    </form>
  </body>
</html>`

func TestParseBuildingOptions(t *testing.T) {
	buildings, err := ParseBuildingOptions(selectRoomFixture)
	if err != nil {
		t.Fatalf("ParseBuildingOptions error: %v", err)
	}
	want := []Building{
		{Code: "AA", Name: "AA - Hauptgebäude (Karlsplatz 13)"},
		{Code: "BB", Name: "BB - Freihaus & Umgebung"},
	}
	if len(buildings) != len(want) {
		t.Fatalf("len = %d, want %d (%+v)", len(buildings), len(want), buildings)
	}
	for i := range want {
		if buildings[i] != want[i] {
			t.Errorf("buildings[%d] = %+v, want %+v", i, buildings[i], want[i])
		}
	}
	if _, err := ParseBuildingOptions("<html></html>"); err == nil {
		t.Errorf("expected error on junk input")
	}
}

func TestParseRoomRows(t *testing.T) {
	rooms, err := ParseRoomRows(roomRowsFixture)
	if err != nil {
		t.Fatalf("ParseRoomRows error: %v", err)
	}
	if len(rooms) != 2 {
		t.Fatalf("len = %d, want 2 (%+v)", len(rooms), rooms)
	}
	want0 := Room{
		Code:         "ACEG01 HS",
		Name:         "ACEG01 HS & mehr",
		Capacity:     120,
		Institute:    "Institut A",
		Mode:         "Lokal & zentral",
		Status:       "Verfügbar",
		BuildingName: "AA - Hauptgebäude",
		Address:      "Karlsplatz 13, 1040 Wien",
		RoomNumber:   "ACEG01 HS",
	}
	if rooms[0] != want0 {
		t.Errorf("rooms[0] = %+v, want %+v", rooms[0], want0)
	}
	if rooms[1].Code != "H8" {
		t.Errorf("rooms[1].Code = %q, want H8", rooms[1].Code)
	}
	if rooms[1].Capacity != 0 {
		t.Errorf("rooms[1].Capacity = %d, want 0", rooms[1].Capacity)
	}
	if rooms[1].Status != "Nicht mehr Verfügbar" {
		t.Errorf("rooms[1].Status = %q", rooms[1].Status)
	}

	empty, err := ParseRoomRows(roomRowsEmptyFixture)
	if err != nil {
		t.Fatalf("empty fixture error: %v", err)
	}
	if len(empty) != 0 {
		t.Errorf("empty fixture len = %d, want 0", len(empty))
	}

	emptyUpdate, err := ParseRoomRows(`<update id="tableForm:roomTbl"><![CDATA[]]></update>`)
	if err != nil {
		t.Fatalf("empty update error: %v", err)
	}
	if len(emptyUpdate) != 0 {
		t.Errorf("empty update len = %d, want 0", len(emptyUpdate))
	}

	if _, err := ParseRoomRows("<html></html>"); err == nil {
		t.Errorf("expected error on junk input")
	}
}

func TestExtractViewState(t *testing.T) {
	if got := ExtractViewState(scheduleFixture); got != "schedule-view-state" {
		t.Errorf("schedule.xml = %q, want schedule-view-state", got)
	}
	if got := ExtractViewState(roomPageFixture); got != "room-view-state" {
		t.Errorf("room-page.html = %q, want room-view-state", got)
	}
	if got := ExtractViewState(`<input value="reordered" name="jakarta.faces.ViewState" type="hidden">`); got != "reordered" {
		t.Errorf("reordered = %q, want reordered", got)
	}
	if got := ExtractViewState("<html></html>"); got != "" {
		t.Errorf("missing = %q, want empty", got)
	}
}

func TestParseScheduleEvents(t *testing.T) {
	events, err := ParseScheduleEvents(scheduleFixture)
	if err != nil {
		t.Fatalf("ParseScheduleEvents error: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("len = %d, want 1", len(events))
	}
	if events[0].Title != "Course" {
		t.Errorf("title = %q, want Course", events[0].Title)
	}
	if events[0].ClassNames != "event_course" {
		t.Errorf("classNames = %q, want event_course", events[0].ClassNames)
	}
	if _, err := ParseScheduleEvents("<partial-response></partial-response>"); err == nil {
		t.Errorf("expected error on missing update")
	}
	if _, err := ParseScheduleEvents(`<update id="calendarForm:schedule"><![CDATA[{"events":null}]]></update>`); err == nil {
		t.Errorf("expected error on events:null")
	}
}

func TestClassifyEvent(t *testing.T) {
	cases := []struct {
		event ScheduleEvent
		want  string
	}{
		{ScheduleEvent{ClassNames: "event_course"}, "blocking"},
		{ScheduleEvent{ClassNames: "event_room_tu_learn"}, "roomTuLearn"},
		{ScheduleEvent{ClassNames: "event_room_tu_learn no_attendance"}, "roomTuLearn"},
		{ScheduleEvent{Title: "roomTUlearn", ClassNames: ""}, "roomTuLearn"},
		{ScheduleEvent{ClassNames: "event_room_tu_learn event_course"}, "blocking"},
		{ScheduleEvent{ClassNames: "event_room_tu_learn unknown"}, "blocking"},
		{ScheduleEvent{ClassNames: "no_attendance"}, "online"},
		{ScheduleEvent{ClassNames: "holiday"}, "holiday"},
		{ScheduleEvent{ClassNames: "holiday event_course"}, "blocking"},
		{ScheduleEvent{ClassNames: "unknown"}, "blocking"},
	}
	for i, tc := range cases {
		if got := ClassifyEvent(tc.event); got != tc.want {
			t.Errorf("case %d: ClassifyEvent(%+v) = %q, want %q", i, tc.event, got, tc.want)
		}
	}
}

func TestViennaTimeConversions(t *testing.T) {
	loc, err := ViennaLocation()
	if err != nil {
		t.Fatalf("ViennaLocation: %v", err)
	}
	cases := []struct {
		y       int
		m       time.Month
		d       int
		h       int
		wantUTC string
	}{
		{2026, time.December, 2, 13, "2026-12-02T12:00:00Z"},
		{2026, time.July, 1, 13, "2026-07-01T11:00:00Z"},
		{2026, time.December, 2, 0, "2026-12-01T23:00:00Z"},
		{2026, time.October, 25, 2, "2026-10-25T00:30:00Z"}, // repeated time; Go picks one offset - assert via formatting below flexibly
	}
	// Last case: Go time.Date for ambiguous 02:30 on fallback day - just check it does not panic and hour in Vienna is 2.
	for i, tc := range cases {
		got := time.Date(tc.y, tc.m, tc.d, tc.h, 0, 0, 0, loc).UTC()
		if i == len(cases)-1 {
			if got.In(loc).Hour() != 2 {
				t.Errorf("case %d: Vienna hour = %d, want 2 (got %s)", i, got.In(loc).Hour(), got.Format(time.RFC3339))
			}
			continue
		}
		if s := got.Format(time.RFC3339); s != tc.wantUTC {
			t.Errorf("case %d: got %s, want %s", i, s, tc.wantUTC)
		}
	}
}

func TestParseEventTime(t *testing.T) {
	if ts, ok := ParseEventTime("2026-12-02T13:00:00+01:00"); !ok || ts.UTC().Format(time.RFC3339) != "2026-12-02T12:00:00Z" {
		t.Errorf("colon offset: %v %v", ts, ok)
	}
	if ts, ok := ParseEventTime("2026-12-02T13:00:00+0100"); !ok || ts.UTC().Format(time.RFC3339) != "2026-12-02T12:00:00Z" {
		t.Errorf("no-colon offset: %v %v", ts, ok)
	}
	if ts, ok := ParseEventTime("2026-12-02T12:00:00Z"); !ok || ts.UTC().Format(time.RFC3339) != "2026-12-02T12:00:00Z" {
		t.Errorf("Z: %v %v", ts, ok)
	}
	if _, ok := ParseEventTime("2026-12-02T13:00:00"); ok {
		t.Errorf("expected ok=false without tz suffix")
	}
	if _, ok := ParseEventTime("not-a-time"); ok {
		t.Errorf("expected ok=false for garbage")
	}
	if _, ok := ParseEventTime(""); ok {
		t.Errorf("expected ok=false for empty")
	}
}
