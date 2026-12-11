package fetch

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "time/tzdata"

	"tu-wien-free-room-finder/internal/tiss"
)

// Config controls a fetch run. Function fields are injectable for tests;
// when nil they default to the real TISS client behaviour.
type Config struct {
	OutDir        string
	Workers       int
	Days          int
	OnlyBuildings []string
	Now           time.Time // if zero, time.Now() is used
	Logger        *log.Logger
	Client        *tiss.Client
	BaseURL       string // overrides Client.BaseURL() for scheduleUrl if set

	FetchBuildings func(ctx context.Context) ([]tiss.Building, error)
	FetchRooms     func(ctx context.Context, building tiss.Building) ([]tiss.Room, error)
	CheckRoom      func(ctx context.Context, session *tiss.Session, room tiss.Room, building tiss.Building, horizonStart, horizonEnd time.Time, bootstrap bool) ([]tiss.ScheduleEvent, error)
	NewSession     func() *tiss.Session
}

// Result summarizes a successful run (also printed by main).
type Result struct {
	Stats        Stats
	OutDir       string
	GeneratedAt  time.Time
	HorizonStart time.Time
	HorizonEnd   time.Time
	Holidays     []Interval
}

// Horizon computes [start,end) in Europe/Vienna: start is today 00:00 Vienna for now, end = start+days.
func Horizon(now time.Time, days int) (time.Time, time.Time, error) {
	loc, err := tiss.ViennaLocation()
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("load Europe/Vienna: %w", err)
	}
	t := now.In(loc)
	start := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, loc)
	end := start.AddDate(0, 0, days)
	return start, end, nil
}

// HorizonStart is a convenience returning only the horizon start.
func HorizonStart(now time.Time) (time.Time, error) {
	start, _, err := Horizon(now, 0)
	return start, err
}

type roomTask struct {
	building tiss.Building
	room     tiss.Room
}

type buildingWork struct {
	building   tiss.Building
	roomsTotal int
	active     []roomTask // tasks in original room order
}

func (c *Config) logger() *log.Logger {
	if c.Logger != nil {
		return c.Logger
	}
	return log.New(discardWriter{}, "", 0)
}

type discardWriter struct{}

func (discardWriter) Write(p []byte) (int, error) { return len(p), nil }

func (c *Config) resolveBaseURL() string {
	if strings.TrimSpace(c.BaseURL) != "" {
		return strings.TrimSuffix(c.BaseURL, "/")
	}
	if c.Client != nil {
		return strings.TrimSuffix(c.Client.BaseURL(), "/")
	}
	return tiss.DefaultBaseURL
}

func (c *Config) resolveFuncs() {
	if c.FetchBuildings == nil {
		client := c.Client
		c.FetchBuildings = func(ctx context.Context) ([]tiss.Building, error) {
			if client == nil {
				client = tiss.NewClient(tiss.Config{})
			}
			return client.FetchBuildings(ctx)
		}
	}
	if c.FetchRooms == nil {
		client := c.Client
		c.FetchRooms = func(ctx context.Context, b tiss.Building) ([]tiss.Room, error) {
			if client == nil {
				client = tiss.NewClient(tiss.Config{})
			}
			return client.FetchRooms(ctx, b)
		}
	}
	if c.CheckRoom == nil {
		c.CheckRoom = func(ctx context.Context, s *tiss.Session, room tiss.Room, b tiss.Building, start, end time.Time, bootstrap bool) ([]tiss.ScheduleEvent, error) {
			return tiss.CheckRoomSchedule(ctx, s, room, b, start, end, bootstrap)
		}
	}
	if c.NewSession == nil {
		client := c.Client
		c.NewSession = func() *tiss.Session {
			if client == nil {
				client = tiss.NewClient(tiss.Config{})
			}
			return client.NewSession()
		}
	}
}

// Run executes the full fetch + atomic publish. On any fatal error (including
// exceeding the 2% failure threshold) nothing is published.
func Run(ctx context.Context, cfg Config) (Result, error) {
	if cfg.Workers == 0 {
		cfg.Workers = 2
	}
	if cfg.Workers < 1 {
		return Result{}, fmt.Errorf("workers must be at least 1")
	}
	if cfg.Days == 0 {
		cfg.Days = 30
	}
	if cfg.Days < 1 {
		return Result{}, fmt.Errorf("days must be at least 1")
	}
	outDir := cfg.OutDir
	if outDir == "" {
		outDir = "docs/data"
	}
	now := cfg.Now
	if now.IsZero() {
		now = time.Now()
	}
	generatedAt := now.UTC()

	horizonStart, horizonEnd, err := Horizon(now, cfg.Days)
	if err != nil {
		return Result{}, err
	}

	log := cfg.logger()
	cfg.resolveFuncs()

	log.Printf("fetching buildings...")
	buildings, err := cfg.FetchBuildings(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("fetch buildings: %w", err)
	}
	if len(buildings) == 0 {
		return Result{}, fmt.Errorf("fetch buildings: no buildings returned")
	}

	// Filter by only-buildings (preserve fetched order).
	var selected []tiss.Building
	if len(cfg.OnlyBuildings) > 0 {
		only := make(map[string]bool, len(cfg.OnlyBuildings))
		for _, code := range cfg.OnlyBuildings {
			code = strings.TrimSpace(code)
			if code != "" {
				only[code] = true
			}
		}
		for _, b := range buildings {
			if only[b.Code] {
				selected = append(selected, b)
			}
		}
	} else {
		selected = buildings
	}
	log.Printf("buildings to process: %d", len(selected))

	works := make([]buildingWork, 0, len(selected))
	roomsTotal := 0
	var tasks []roomTask
	for _, b := range selected {
		log.Printf("fetching rooms for building %s...", b.Code)
		rooms, err := cfg.FetchRooms(ctx, b)
		if err != nil {
			return Result{}, fmt.Errorf("fetch rooms for building %s: %w", b.Code, err)
		}
		roomsTotal += len(rooms)
		work := buildingWork{building: b, roomsTotal: len(rooms)}
		for _, room := range rooms {
			if room.Status != "Verfügbar" {
				continue
			}
			task := roomTask{building: b, room: room}
			work.active = append(work.active, task)
			tasks = append(tasks, task)
		}
		works = append(works, work)
		log.Printf("building %s: %d rooms total, %d active", b.Code, len(rooms), len(work.active))
	}

	roomsActive := len(tasks)
	if roomsActive == 0 {
		return Result{}, fmt.Errorf("no active rooms found")
	}

	// Per-task results indexed like tasks.
	type taskResult struct {
		spans    []Span
		holidays []Interval
		failed   bool
		err      error
		done     bool
	}
	results := make([]taskResult, len(tasks))

	workers := cfg.Workers
	if workers > len(tasks) {
		workers = len(tasks)
	}
	if workers < 1 {
		workers = 1
	}
	log.Printf("checking %d active rooms with %d workers...", roomsActive, workers)

	jobs := make(chan int)
	var completed atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var session *tiss.Session
			bootstrapped := false
			for idx := range jobs {
				task := tasks[idx]

				if session == nil {
					session = cfg.NewSession()
					bootstrapped = false
				}
				events, checkErr := cfg.CheckRoom(ctx, session, task.room, task.building, horizonStart, horizonEnd, !bootstrapped)
				if checkErr == nil {
					bootstrapped = true
				} else {
					// Rate-limited or non-retryable: room failure, drop session.
					var ue *tiss.UpstreamError
					isUE := errors.As(checkErr, &ue)
					rateLimited := isUE && ue.RateLimited
					nonRetryable := isUE && !ue.Retryable
					if rateLimited || nonRetryable {
						results[idx] = taskResult{failed: true, err: checkErr}
						session = nil
						bootstrapped = false
						log.Printf("warning: room %s check failed (non-retryable): %v", task.room.Code, checkErr)
						if n := completed.Add(1); n%100 == 0 {
							log.Printf("progress: %d/%d rooms checked", n, roomsActive)
						}
						continue
					}
					// Retry once with a fresh session.
					session = cfg.NewSession()
					events2, retryErr := cfg.CheckRoom(ctx, session, task.room, task.building, horizonStart, horizonEnd, true)
					if retryErr != nil {
						results[idx] = taskResult{failed: true, err: retryErr}
						session = nil
						bootstrapped = false
						log.Printf("warning: room %s check failed after retry: %v", task.room.Code, retryErr)
						if n := completed.Add(1); n%100 == 0 {
							log.Printf("progress: %d/%d rooms checked", n, roomsActive)
						}
						continue
					}
					events = events2
					bootstrapped = true
				}

				spans, holidays, failed := ConvertRoomEvents(events, horizonStart, horizonEnd)
				if failed {
					results[idx] = taskResult{failed: true, err: fmt.Errorf("room %s has an invalid blocking event", task.room.Code)}
					log.Printf("warning: room %s has an invalid blocking event; omitting room", task.room.Code)
					if n := completed.Add(1); n%100 == 0 {
						log.Printf("progress: %d/%d rooms checked", n, roomsActive)
					}
					continue
				}
				results[idx] = taskResult{spans: spans, holidays: holidays, done: true}
				if n := completed.Add(1); n%100 == 0 {
					log.Printf("progress: %d/%d rooms checked", n, roomsActive)
				}
			}
		}()
	}

	go func() {
		for i := range tasks {
			jobs <- i
		}
		close(jobs)
	}()
	wg.Wait()

	roomsFailed := 0
	for _, r := range results {
		if r.failed {
			roomsFailed++
		}
	}
	roomsEmitted := roomsActive - roomsFailed

	// Failure policy: strictly greater than 2% of active rooms aborts; active==0 already handled.
	if roomsActive == 0 {
		return Result{}, fmt.Errorf("no active rooms found")
	}
	if roomsFailed*50 > roomsActive { // failed/active > 1/50  <=>  >2%
		return Result{}, fmt.Errorf("too many room failures: %d of %d active rooms failed (more than 2%%); aborting publish", roomsFailed, roomsActive)
	}

	// Global holidays from emitted (successful) rooms only.
	var allHolidays []Interval
	for _, r := range results {
		if r.done {
			allHolidays = append(allHolidays, r.holidays...)
		}
	}
	holidays := MergeHolidays(allHolidays)
	if holidays == nil {
		holidays = []Interval{}
	}

	baseURL := cfg.resolveBaseURL()

	// Map task index by building+room code for composing per-building outputs in original order.
	// Tasks were appended in building order, so iterate works and pick their task results correspondingly.
	// Build a queue of task indices per building by scanning tasks linearly.
	taskIdxByBuilding := make(map[string][]int)
	for i, t := range tasks {
		taskIdxByBuilding[t.building.Code] = append(taskIdxByBuilding[t.building.Code], i)
	}

	horizonStartStr := formatRFC3339UTC(horizonStart)
	horizonEndStr := formatRFC3339UTC(horizonEnd)
	generatedAtStr := formatRFC3339UTC(generatedAt)

	files := make(map[string][]byte)
	indexBuildings := make([]IndexBuilding, 0, len(works))

	for _, work := range works {
		b := work.building
		outRooms := []OutputRoom{}
		for _, idx := range taskIdxByBuilding[b.Code] {
			r := results[idx]
			if !r.done {
				continue
			}
			room := tasks[idx].room
			spans := r.spans
			if spans == nil {
				spans = []Span{}
			}
			scheduleURL := baseURL + "/roomSchedule.xhtml?roomCode=" + url.QueryEscape(room.Code)
			q := room.RoomNumber
			if q == "" {
				q = room.Code
			}
			mapsURL := "https://maps.tuwien.ac.at/?q=" + url.QueryEscape(q) + "#map"
			outRooms = append(outRooms, OutputRoom{
				Code:        room.Code,
				RoomNumber:  room.RoomNumber,
				Name:        room.Name,
				Capacity:    room.Capacity,
				Mode:        room.Mode,
				Address:     room.Address,
				ScheduleURL: scheduleURL,
				MapsURL:     mapsURL,
				Spans:       spans,
			})
		}

		buildingFile := BuildingFile{
			GeneratedAt:  generatedAtStr,
			HorizonStart: horizonStartStr,
			HorizonEnd:   horizonEndStr,
			Building:     BuildingInfo{Code: b.Code, Name: b.Name},
			Rooms:        outRooms,
		}
		data, err := marshalJSON(buildingFile)
		if err != nil {
			return Result{}, fmt.Errorf("marshal building %s: %w", b.Code, err)
		}
		fileRel := "buildings/" + b.Code + ".json"
		files[fileRel] = data
		indexBuildings = append(indexBuildings, IndexBuilding{
			Code:  b.Code,
			Name:  b.Name,
			File:  fileRel,
			Rooms: len(outRooms),
		})
	}
	if indexBuildings == nil {
		indexBuildings = []IndexBuilding{}
	}

	index := IndexFile{
		GeneratedAt:  generatedAtStr,
		HorizonStart: horizonStartStr,
		HorizonEnd:   horizonEndStr,
		TimeZone:     "Europe/Vienna",
		Holidays:     intervalsToJSON(holidays),
		Buildings:    indexBuildings,
		Stats: Stats{
			Buildings:    len(works),
			RoomsTotal:   roomsTotal,
			RoomsActive:  roomsActive,
			RoomsEmitted: roomsEmitted,
			RoomsFailed:  roomsFailed,
		},
	}
	indexData, err := marshalJSON(index)
	if err != nil {
		return Result{}, fmt.Errorf("marshal index: %w", err)
	}
	files["index.json"] = indexData

	log.Printf("publishing %d building file(s) and index to %s...", len(works), outDir)
	if err := publishAtomic(outDir, files); err != nil {
		return Result{}, err
	}
	log.Printf("publish complete: buildings=%d roomsTotal=%d roomsActive=%d roomsEmitted=%d roomsFailed=%d",
		index.Stats.Buildings, index.Stats.RoomsTotal, index.Stats.RoomsActive, index.Stats.RoomsEmitted, index.Stats.RoomsFailed)

	return Result{
		Stats:        index.Stats,
		OutDir:       outDir,
		GeneratedAt:  generatedAt,
		HorizonStart: horizonStart,
		HorizonEnd:   horizonEnd,
		Holidays:     holidays,
	}, nil
}
