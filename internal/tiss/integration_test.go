package tiss

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	_ "time/tzdata"
)

type recordedCall struct {
	Method string
	Path   string
	Query  url.Values
	Header http.Header
	Body   url.Values // parsed form for POSTs, nil for GETs
}

type fakeTiss struct {
	mu             sync.Mutex
	roomRows       []string
	paginationRows []string
	schedules      map[string][]ScheduleEvent
	failSchedule   map[string]bool // room codes whose schedule POST returns 500
	calls          []recordedCall
	roomSequence   []string // "get:R00" / "post:R00"
}

func makeRow(code string) string {
	return fmt.Sprintf(`<tr data-ri="0"><td><a href="/events/roomSchedule.xhtml?roomCode=%s">%s Room</a></td><td>10</td><td>Institute</td><td>Lokal</td><td>Verfügbar</td><td>AA</td><td>Karlsplatz 13, 1040 Wien</td><td>%s</td></tr>`,
		url.QueryEscape(code), code, code)
}

func makeSelectPage() string {
	return `<!doctype html>
    <html><head><title>Raum verwalten | TU Wien</title></head><body>
      <select name="filterForm:roomFilter:selectBuildingLb">
        <option value="">-- Alle --</option>
        <option value="AA">AA - Hauptgebäude</option>
      </select>
      <input type="hidden" name="jakarta.faces.ViewState" value="select-vs-1">
    </body></html>`
}

func makeSearchResponse(rows []string) string {
	return `<partial-response><changes>
    <update id="tableForm:roomTbl"><![CDATA[<table id="tableForm:roomTbl"><tbody>` + strings.Join(rows, "") + `</tbody></table>]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[search-vs-2]]></update>
  </changes></partial-response>`
}

func makePaginationResponse(rows []string) string {
	return `<partial-response><changes>
    <update id="tableForm:roomTbl"><![CDATA[` + strings.Join(rows, "") + `]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[page-vs-3]]></update>
  </changes></partial-response>`
}

func makeRoomPage(code string) string {
	return `<!doctype html>
    <html><head><title>Raumbelegung - ` + code + ` | TU Wien</title></head><body>
      <div id="calendarForm:schedule"></div>
      <input type="hidden" name="jakarta.faces.ViewState" value="room-vs-` + code + `">
    </body></html>`
}

func makeScheduleResponse(events []ScheduleEvent) string {
	if events == nil {
		events = []ScheduleEvent{}
	}
	payload, _ := json.Marshal(map[string]any{"events": events})
	return `<partial-response><changes>
    <update id="calendarForm:schedule"><![CDATA[` + string(payload) + `]]></update>
    <update id="jakarta.faces.ViewState"><![CDATA[schedule-vs]]></update>
  </changes></partial-response>`
}

func (f *fakeTiss) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body url.Values
		if r.Method == http.MethodPost {
			_ = r.ParseForm()
			body = r.Form
		}
		f.mu.Lock()
		f.calls = append(f.calls, recordedCall{
			Method: r.Method,
			Path:   r.URL.Path,
			Query:  r.URL.Query(),
			Header: r.Header.Clone(),
			Body:   body,
		})
		f.mu.Unlock()

		switch r.URL.Path {
		case "/events/selectRoom.xhtml":
			if r.Method == http.MethodGet {
				if !r.URL.Query().Has("dswid") {
					w.Header().Set("Set-Cookie", "JSESSIONID=fake-session")
					_, _ = w.Write([]byte("<title>Loading...</title>"))
					return
				}
				w.Header().Set("Set-Cookie", "TISS_LANG=de")
				_, _ = w.Write([]byte(makeSelectPage()))
				return
			}
			// POST
			source := body.Get("jakarta.faces.source")
			if source == "filterForm:roomFilter:searchButton" {
				w.Header().Set("Content-Type", "application/xml")
				_, _ = w.Write([]byte(makeSearchResponse(f.roomRows)))
				return
			}
			if source == "tableForm:roomTbl" {
				w.Header().Set("Content-Type", "application/xml")
				_, _ = w.Write([]byte(makePaginationResponse(f.paginationRows)))
				return
			}
			w.WriteHeader(http.StatusNotFound)
			return

		case "/events/roomSchedule.xhtml":
			code := r.URL.Query().Get("roomCode")
			if r.Method == http.MethodGet {
				f.mu.Lock()
				f.roomSequence = append(f.roomSequence, "get:"+code)
				f.mu.Unlock()
				if !r.URL.Query().Has("dswid") {
					w.Header().Set("Set-Cookie", "JSESSIONID=fake-session")
					_, _ = w.Write([]byte("<title>Loading...</title>"))
					return
				}
				w.Header().Set("Set-Cookie", "TISS_LANG=de")
				_, _ = w.Write([]byte(makeRoomPage(code)))
				return
			}
			postedCode := body.Get("calendarForm:selectRoomLb")
			f.mu.Lock()
			f.roomSequence = append(f.roomSequence, "post:"+postedCode)
			f.mu.Unlock()
			if f.failSchedule != nil && f.failSchedule[postedCode] {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte("upstream failure"))
				return
			}
			events := []ScheduleEvent{}
			if f.schedules != nil {
				if ev, ok := f.schedules[postedCode]; ok {
					events = ev
				}
			}
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(makeScheduleResponse(events)))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("not found"))
	})
}

func (f *fakeTiss) callsFor(path string) []recordedCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []recordedCall
	for _, c := range f.calls {
		if c.Path == path {
			out = append(out, c)
		}
	}
	return out
}

func rows30() []string {
	rows := make([]string, 30)
	for i := 0; i < 30; i++ {
		rows[i] = makeRow(fmt.Sprintf("R%02d", i))
	}
	return rows
}

func TestFetchRoomsPaginationCookiesAndViewState(t *testing.T) {
	fake := &fakeTiss{roomRows: rows30(), paginationRows: []string{makeRow("R30")}}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()

	client := NewClient(Config{BaseURL: srv.URL + "/events", Throttle: 0, Timeout: 5 * time.Second})
	rooms, err := client.FetchRooms(context.Background(), Building{Code: "AA"})
	if err != nil {
		t.Fatalf("FetchRooms error: %v", err)
	}
	if len(rooms) != 31 {
		t.Fatalf("len rooms = %d, want 31", len(rooms))
	}
	if rooms[0].Code != "R00" || rooms[30].Code != "R30" {
		t.Errorf("first/last = %q/%q, want R00/R30", rooms[0].Code, rooms[30].Code)
	}

	selectCalls := fake.callsFor("/events/selectRoom.xhtml")
	if len(selectCalls) < 4 {
		t.Fatalf("select calls = %d, want at least 4", len(selectCalls))
	}
	// First GET: no dswid, no Cookie header.
	if selectCalls[0].Method != http.MethodGet {
		t.Fatalf("first call method = %s", selectCalls[0].Method)
	}
	if selectCalls[0].Query.Has("dswid") {
		t.Errorf("first GET should not have dswid")
	}
	if cookie := selectCalls[0].Header.Get("Cookie"); cookie != "" {
		t.Errorf("first GET Cookie = %q, want empty", cookie)
	}
	// Second GET: dswid/dsrid, cookie reuse incl JSESSIONID and dsrwid cookie.
	if selectCalls[1].Method != http.MethodGet {
		t.Fatalf("second call method = %s", selectCalls[1].Method)
	}
	dswid := selectCalls[1].Query.Get("dswid")
	dsrid := selectCalls[1].Query.Get("dsrid")
	if dswid == "" || dsrid == "" {
		t.Fatalf("second GET missing dswid/dsrid: %v", selectCalls[1].Query)
	}
	cookie1 := selectCalls[1].Header.Get("Cookie")
	if !strings.Contains(cookie1, "JSESSIONID=fake-session") {
		t.Errorf("second GET Cookie should contain JSESSIONID, got %q", cookie1)
	}
	if !strings.Contains(cookie1, fmt.Sprintf("dsrwid-%s=%s", dsrid, dswid)) {
		t.Errorf("second GET Cookie should contain dsrwid-%s=%s, got %q", dsrid, dswid, cookie1)
	}

	// POSTs
	var posts []recordedCall
	for _, c := range selectCalls {
		if c.Method == http.MethodPost {
			posts = append(posts, c)
		}
	}
	if len(posts) != 2 {
		t.Fatalf("POSTs = %d, want 2", len(posts))
	}
	p0 := posts[0].Body
	checks := map[string]string{
		"jakarta.faces.ViewState":                "select-vs-1",
		"jakarta.faces.ClientWindow":             dswid,
		"filterForm:roomFilter:selectBuildingLb": "AA",
		"filterForm:roomFilter:minimumCapacity":  "0",
		"filterForm:quickSearchTerm":             "",
		"filterForm:roomFilter:selectRoomLb":     "",
		"filterForm_SUBMIT":                      "1",
		"jakarta.faces.behavior.event":           "action",
		"jakarta.faces.partial.event":            "click",
		"jakarta.faces.source":                   "filterForm:roomFilter:searchButton",
		"jakarta.faces.partial.ajax":             "true",
		"filterForm":                             "filterForm",
		"jakarta.faces.partial.execute":          "filterForm:roomFilter filterForm:roomFilter:searchButton",
		"jakarta.faces.partial.render":           "filterForm tableForm",
		"filterForm:roomFilter:searchButton":     "Anzeigen",
	}
	for k, want := range checks {
		if got := p0.Get(k); got != want {
			t.Errorf("search POST %s = %q, want %q", k, got, want)
		}
	}
	if p0.Has("javax.faces.ViewState") || p0.Has("javax.faces.ClientWindow") {
		t.Errorf("search POST should not contain javax.faces fields")
	}
	if !strings.Contains(posts[0].Header.Get("Cookie"), "TISS_LANG=de") {
		t.Errorf("search POST Cookie should contain TISS_LANG=de, got %q", posts[0].Header.Get("Cookie"))
	}
	if ua := posts[0].Header.Get("User-Agent"); ua != UserAgent {
		t.Errorf("User-Agent = %q", ua)
	}

	p1 := posts[1].Body
	if got := p1.Get("tableForm:roomTbl_first"); got != "30" {
		t.Errorf("pagination first = %q, want 30", got)
	}
	if got := p1.Get("tableForm:roomTbl_rows"); got != "30" {
		t.Errorf("pagination rows = %q, want 30", got)
	}
	if got := p1.Get("jakarta.faces.ViewState"); got != "search-vs-2" {
		t.Errorf("pagination ViewState = %q, want search-vs-2", got)
	}
	if got := p1.Get("jakarta.faces.ClientWindow"); got != dswid {
		t.Errorf("pagination ClientWindow = %q, want %q", got, dswid)
	}
}

func TestFetchRoomsEmptyPagination(t *testing.T) {
	fake := &fakeTiss{roomRows: rows30(), paginationRows: []string{}}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()

	client := NewClient(Config{BaseURL: srv.URL + "/events", Throttle: 0, Timeout: 5 * time.Second})
	rooms, err := client.FetchRooms(context.Background(), Building{Code: "AA"})
	if err != nil {
		t.Fatalf("FetchRooms error: %v", err)
	}
	if len(rooms) != 30 {
		t.Fatalf("len = %d, want 30", len(rooms))
	}
	posts := 0
	for _, c := range fake.callsFor("/events/selectRoom.xhtml") {
		if c.Method == http.MethodPost {
			posts++
		}
	}
	if posts != 2 {
		t.Errorf("POSTs = %d, want 2", posts)
	}
}

func TestCheckRoomScheduleFields(t *testing.T) {
	fake := &fakeTiss{
		roomRows: []string{makeRow("FREE")},
		schedules: map[string][]ScheduleEvent{
			"FREE": {
				{Title: "Course", Start: "2026-12-02T13:00:00+01:00", End: "2026-12-02T15:00:00+01:00", ClassNames: "event_course"},
			},
		},
	}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()

	client := NewClient(Config{BaseURL: srv.URL + "/events", Throttle: 0, Timeout: 5 * time.Second})
	session := client.NewSession()
	horizonStart := time.Date(2026, time.December, 2, 12, 0, 0, 0, time.UTC) // 13:00 Vienna same day
	horizonEnd := time.Date(2026, time.December, 2, 16, 0, 0, 0, time.UTC)
	events, err := CheckRoomSchedule(context.Background(), session, Room{Code: "FREE"}, Building{Code: "AA"}, horizonStart, horizonEnd, true)
	if err != nil {
		t.Fatalf("CheckRoomSchedule error: %v", err)
	}
	if len(events) != 1 || events[0].Title != "Course" {
		t.Fatalf("events = %+v", events)
	}

	// GET before POST
	fake.mu.Lock()
	seq := append([]string(nil), fake.roomSequence...)
	fake.mu.Unlock()
	// Bootstrap does two GETs (plain, then with dswid), then the POST.
	if len(seq) < 2 || seq[0] != "get:FREE" || seq[len(seq)-1] != "post:FREE" {
		t.Errorf("roomSequence = %v, want get(s) before post for FREE", seq)
	}

	calls := fake.callsFor("/events/roomSchedule.xhtml")
	var post *recordedCall
	for i := range calls {
		if calls[i].Method == http.MethodPost {
			post = &calls[i]
			break
		}
	}
	if post == nil {
		t.Fatalf("no schedule POST recorded")
	}
	body := post.Body
	wantFields := map[string]string{
		"calendarForm:scheduleDate_input": "02.12.2026",
		"calendarForm:schedule_start":     "2026-12-02T12:00:00Z",
		"calendarForm:schedule_end":       "2026-12-02T16:00:00Z",
		"calendarForm:selectBuildingLb":   "AA",
		"calendarForm:selectRoomLb":       "FREE",
		"calendarForm:schedule_view":      "timeGridWeek",
		"calendarForm_SUBMIT":             "1",
		"jakarta.faces.partial.ajax":      "true",
		"jakarta.faces.source":            "calendarForm:schedule",
	}
	for k, want := range wantFields {
		if got := body.Get(k); got != want {
			t.Errorf("schedule POST %s = %q, want %q", k, got, want)
		}
	}
	if body.Get("jakarta.faces.ClientWindow") != session.Dswid() {
		t.Errorf("ClientWindow = %q, want session dswid %q", body.Get("jakarta.faces.ClientWindow"), session.Dswid())
	}
	if body.Has("javax.faces.ViewState") {
		t.Errorf("schedule POST should not contain javax.faces.ViewState")
	}
}

func TestFetchBuildingsIntegration(t *testing.T) {
	fake := &fakeTiss{roomRows: []string{makeRow("R00")}}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	client := NewClient(Config{BaseURL: srv.URL + "/events", Throttle: 0, Timeout: 5 * time.Second})
	buildings, err := client.FetchBuildings(context.Background())
	if err != nil {
		t.Fatalf("FetchBuildings: %v", err)
	}
	if len(buildings) != 1 || buildings[0].Code != "AA" {
		t.Fatalf("buildings = %+v", buildings)
	}
}
