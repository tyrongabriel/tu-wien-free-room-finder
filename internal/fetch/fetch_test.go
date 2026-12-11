package fetch

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "time/tzdata"

	"tu-wien-free-room-finder/internal/tiss"
)

func mustTime(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

func TestConvertRoomEventsSpansAndHolidays(t *testing.T) {
	start := mustTime("2026-12-02T00:00:00Z")
	end := mustTime("2026-12-03T00:00:00Z")
	events := []tiss.ScheduleEvent{
		// blocking partially before horizon -> clipped
		{Title: "Course", ClassNames: "event_course", Start: "2026-12-01T22:00:00Z", End: "2026-12-02T02:00:00Z"},
		// learn overlapping + touching -> merged
		{Title: "roomTUlearn", ClassNames: "event_room_tu_learn", Start: "2026-12-02T01:00:00Z", End: "2026-12-02T03:00:00Z"},
		{Title: "roomTUlearn", ClassNames: "event_room_tu_learn no_attendance", Start: "2026-12-02T03:00:00Z", End: "2026-12-02T05:00:00Z"},
		// online invalid (end<=start) -> dropped, not a failure
		{Title: "Online", ClassNames: "no_attendance", Start: "2026-12-02T06:00:00Z", End: "2026-12-02T06:00:00Z"},
		// online valid
		{Title: "Online2", ClassNames: "no_attendance", Start: "2026-12-02T10:00:00+00:00", End: "2026-12-02T11:00:00+00:00"},
		// holidays overlapping -> merged in global list helper inside convert
		{Title: "Holiday", ClassNames: "holiday", Start: "2026-12-02T00:00:00Z", End: "2026-12-02T12:00:00Z"},
		{Title: "Holiday2", ClassNames: "holiday", Start: "2026-12-02T12:00:00Z", End: "2026-12-03T00:00:00Z"},
		// holiday invalid -> dropped
		{Title: "BadHoliday", ClassNames: "holiday", Start: "garbage", End: "garbage"},
		// blocking entirely outside horizon -> clipped empty, dropped (not failure)
		{Title: "Outside", ClassNames: "event_course", Start: "2026-12-05T00:00:00Z", End: "2026-12-05T02:00:00Z"},
		// learn invalid -> dropped
		{Title: "BadLearn", ClassNames: "event_room_tu_learn", Start: "nope", End: "nope"},
	}

	spans, holidays, failed := ConvertRoomEvents(events, start, end)
	if failed {
		t.Fatalf("failed = true, want false")
	}
	wantSpans := []Span{
		{Start: start.Unix(), End: mustTime("2026-12-02T02:00:00Z").Unix(), Type: "b"},
		{Start: mustTime("2026-12-02T01:00:00Z").Unix(), End: mustTime("2026-12-02T05:00:00Z").Unix(), Type: "l"},
		{Start: mustTime("2026-12-02T10:00:00Z").Unix(), End: mustTime("2026-12-02T11:00:00Z").Unix(), Type: "o"},
	}
	// spans sorted by start then type: b(00:00), l(01:00), o(10:00)
	if len(spans) != len(wantSpans) {
		t.Fatalf("spans = %+v, want %+v", spans, wantSpans)
	}
	for i := range wantSpans {
		if spans[i] != wantSpans[i] {
			t.Errorf("spans[%d] = %+v, want %+v", i, spans[i], wantSpans[i])
		}
	}
	wantHolidays := []Interval{{Start: start.Unix(), End: end.Unix()}}
	if len(holidays) != 1 || holidays[0] != wantHolidays[0] {
		t.Errorf("holidays = %+v, want %+v", holidays, wantHolidays)
	}

	// JSON shape of a span: [s,e,"b"]
	data, err := json.Marshal(spans[0])
	if err != nil {
		t.Fatal(err)
	}
	wantJSON := fmt.Sprintf("[%d,%d,\"b\"]", wantSpans[0].Start, wantSpans[0].End)
	if string(data) != wantJSON {
		t.Errorf("span JSON = %s, want %s", data, wantJSON)
	}
}

func TestConvertInvalidBlockingFails(t *testing.T) {
	start := mustTime("2026-12-02T00:00:00Z")
	end := mustTime("2026-12-03T00:00:00Z")
	_, _, failed := ConvertRoomEvents([]tiss.ScheduleEvent{
		{Title: "Course", ClassNames: "event_course", Start: "not-a-time", End: "2026-12-02T02:00:00Z"},
	}, start, end)
	if !failed {
		t.Errorf("invalid blocking should fail the room")
	}
	_, _, failed = ConvertRoomEvents([]tiss.ScheduleEvent{
		{Title: "Bad", ClassNames: "event_course", Start: "2026-12-02T03:00:00Z", End: "2026-12-02T02:00:00Z"},
	}, start, end)
	if !failed {
		t.Errorf("end<=start blocking should fail the room")
	}
}

func TestViennaHorizon(t *testing.T) {
	now := mustTime("2026-12-02T12:30:00Z") // 13:30 Vienna
	start, end, err := Horizon(now, 30)
	if err != nil {
		t.Fatal(err)
	}
	if got := start.UTC().Format(time.RFC3339); got != "2026-12-01T23:00:00Z" {
		t.Errorf("start = %s, want 2026-12-01T23:00:00Z", got)
	}
	if got := end.UTC().Format(time.RFC3339); got != "2026-12-31T23:00:00Z" {
		t.Errorf("end = %s, want 2026-12-31T23:00:00Z", got)
	}
	if got := tiss.ScheduleDateInput(start); got != "02.12.2026" {
		t.Errorf("scheduleDate_input = %s, want 02.12.2026", got)
	}
}

func runThresholdScenario(t *testing.T, badCount int) (outDir string, result Result, err error) {
	t.Helper()
	parent := t.TempDir()
	outDir = filepath.Join(parent, "data")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := "keep-me-sentinel"
	if err := os.WriteFile(filepath.Join(outDir, "index.json"), []byte(sentinel), 0o644); err != nil {
		t.Fatal(err)
	}

	buildings := []tiss.Building{{Code: "AA", Name: "AA - Hauptgebäude"}}
	rooms := make([]tiss.Room, 100)
	bad := make(map[string]bool)
	for i := 0; i < 100; i++ {
		code := fmt.Sprintf("R%03d", i)
		rooms[i] = tiss.Room{
			Code: code, RoomNumber: code, Name: code + " Room", Capacity: 10,
			Mode: "Lokal", Status: "Verfügbar", Address: "Karlsplatz 13",
		}
		if i < badCount {
			bad[code] = true
		}
	}

	client := tiss.NewClient(tiss.Config{BaseURL: "https://tiss.tuwien.ac.at/events", Throttle: 0, Timeout: 5 * time.Second})
	cfg := Config{
		OutDir:  outDir,
		Workers: 4,
		Days:    1,
		Now:     mustTime("2026-12-02T12:00:00Z"),
		Client:  client,
		FetchBuildings: func(ctx context.Context) ([]tiss.Building, error) {
			return buildings, nil
		},
		FetchRooms: func(ctx context.Context, b tiss.Building) ([]tiss.Room, error) {
			return rooms, nil
		},
		CheckRoom: func(ctx context.Context, s *tiss.Session, room tiss.Room, b tiss.Building, start, end time.Time, bootstrap bool) ([]tiss.ScheduleEvent, error) {
			if bad[room.Code] {
				return nil, &tiss.UpstreamError{Status: 500, Retryable: true, Message: "TISS returned HTTP 500"}
			}
			// One holiday event inside the horizon (2026-12-02 Vienna day: 2026-12-01T23Z .. 2026-12-02T23Z)
			return []tiss.ScheduleEvent{
				{Title: "Holiday", ClassNames: "holiday", Start: "2026-12-02T00:00:00+01:00", End: "2026-12-02T23:59:59+01:00"},
			}, nil
		},
		NewSession: func() *tiss.Session { return client.NewSession() },
	}
	result, err = Run(context.Background(), cfg)
	return outDir, result, err
}

func TestFetchFailureThresholdAbortsAndLeavesOutUntouched(t *testing.T) {
	// 3 failures out of 100 active = 3% > 2% -> abort, publish nothing.
	outDir, _, err := runThresholdScenario(t, 3)
	if err == nil {
		t.Fatalf("expected threshold error, got success")
	}
	if !strings.Contains(err.Error(), "too many room failures") {
		t.Errorf("error = %v, want threshold message", err)
	}
	content, readErr := os.ReadFile(filepath.Join(outDir, "index.json"))
	if readErr != nil {
		t.Fatalf("sentinel index.json missing: %v", readErr)
	}
	if string(content) != "keep-me-sentinel" {
		t.Errorf("out dir was touched: index.json = %q", content)
	}
	if _, statErr := os.Stat(filepath.Join(outDir, "buildings")); !os.IsNotExist(statErr) {
		t.Errorf("buildings dir should not have been created on abort (stat err = %v)", statErr)
	}
	// No staging leftovers in parent.
	parent := filepath.Dir(outDir)
	entries, _ := os.ReadDir(parent)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".staging-") {
			t.Errorf("staging dir left behind: %s", e.Name())
		}
	}
}

func TestFetchFailureThresholdExactlyTwoPercentPublishes(t *testing.T) {
	// 2/100 = exactly 2%, strictly-greater rule -> publish succeeds.
	outDir, result, err := runThresholdScenario(t, 2)
	if err != nil {
		t.Fatalf("expected success at exactly 2%%, got %v", err)
	}
	if result.Stats.RoomsFailed != 2 || result.Stats.RoomsEmitted != 98 || result.Stats.RoomsActive != 100 || result.Stats.RoomsTotal != 100 {
		t.Errorf("stats = %+v", result.Stats)
	}
	indexData, err := os.ReadFile(filepath.Join(outDir, "index.json"))
	if err != nil {
		t.Fatal(err)
	}
	var index IndexFile
	if err := json.Unmarshal(indexData, &index); err != nil {
		t.Fatal(err)
	}
	if index.TimeZone != "Europe/Vienna" || index.Stats.RoomsEmitted != 98 {
		t.Errorf("index = %+v", index)
	}
	if len(index.Holidays) != 1 {
		t.Errorf("holidays = %v, want 1 merged interval", index.Holidays)
	}
	if len(index.Buildings) != 1 || index.Buildings[0].File != "buildings/AA.json" || index.Buildings[0].Rooms != 98 {
		t.Errorf("index buildings = %+v", index.Buildings)
	}
	buildingData, err := os.ReadFile(filepath.Join(outDir, "buildings", "AA.json"))
	if err != nil {
		t.Fatal(err)
	}
	var bf BuildingFile
	if err := json.Unmarshal(buildingData, &bf); err != nil {
		t.Fatal(err)
	}
	if bf.Building.Code != "AA" || len(bf.Rooms) != 98 {
		t.Fatalf("building file = code %s rooms %d", bf.Building.Code, len(bf.Rooms))
	}
	room := bf.Rooms[0]
	if room.ScheduleURL != "https://tiss.tuwien.ac.at/events/roomSchedule.xhtml?roomCode="+room.Code {
		t.Errorf("scheduleUrl = %s", room.ScheduleURL)
	}
	if !strings.HasPrefix(room.MapsURL, "https://maps.tuwien.ac.at/?q=") || !strings.HasSuffix(room.MapsURL, "#map") {
		t.Errorf("mapsUrl = %s", room.MapsURL)
	}
	if room.Spans == nil {
		t.Errorf("spans should be [] not null")
	}
	// Failed rooms R000/R001 must be omitted; first emitted is R002.
	if room.Code != "R002" {
		t.Errorf("first emitted room = %s, want R002", room.Code)
	}
}
