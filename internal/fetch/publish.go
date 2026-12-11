package fetch

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"

	_ "time/tzdata"
)

// Stats mirrors index.json stats.
type Stats struct {
	Buildings    int `json:"buildings"`
	RoomsTotal   int `json:"roomsTotal"`
	RoomsActive  int `json:"roomsActive"`
	RoomsEmitted int `json:"roomsEmitted"`
	RoomsFailed  int `json:"roomsFailed"`
}

// IndexBuilding is one entry in index.json buildings[].
type IndexBuilding struct {
	Code  string `json:"code"`
	Name  string `json:"name"`
	File  string `json:"file"`
	Rooms int    `json:"rooms"`
}

// IndexFile is index.json.
type IndexFile struct {
	GeneratedAt  string          `json:"generatedAt"`
	HorizonStart string          `json:"horizonStart"`
	HorizonEnd   string          `json:"horizonEnd"`
	TimeZone     string          `json:"timeZone"`
	Holidays     [][]int64       `json:"holidays"`
	Buildings    []IndexBuilding `json:"buildings"`
	Stats        Stats           `json:"stats"`
}

// BuildingInfo is the building object in buildings/<CODE>.json.
type BuildingInfo struct {
	Code string `json:"code"`
	Name string `json:"name"`
}

// OutputRoom is one emitted room (institute/status/buildingName omitted per spec).
type OutputRoom struct {
	Code        string `json:"code"`
	RoomNumber  string `json:"roomNumber"`
	Name        string `json:"name"`
	Capacity    int    `json:"capacity"`
	Mode        string `json:"mode"`
	Address     string `json:"address"`
	ScheduleURL string `json:"scheduleUrl"`
	MapsURL     string `json:"mapsUrl"`
	Spans       []Span `json:"spans"`
}

// BuildingFile is buildings/<CODE>.json.
type BuildingFile struct {
	GeneratedAt  string       `json:"generatedAt"`
	HorizonStart string       `json:"horizonStart"`
	HorizonEnd   string       `json:"horizonEnd"`
	Building     BuildingInfo `json:"building"`
	Rooms        []OutputRoom `json:"rooms"`
}

func formatRFC3339UTC(t time.Time) string {
	return t.UTC().Format(time.RFC3339)
}

func intervalsToJSON(ivs []Interval) [][]int64 {
	out := make([][]int64, 0, len(ivs))
	for _, iv := range ivs {
		out = append(out, []int64{iv.Start, iv.End})
	}
	return out
}

// publishAtomic writes all files (name -> content, names are relative paths like
// "index.json" and "buildings/AA.json") into a staging dir sibling to outDir,
// then renames each into place. Staging is removed on success and on failure.
func publishAtomic(outDir string, files map[string][]byte) error {
	if outDir == "" {
		return fmt.Errorf("output directory is empty")
	}
	// Deterministic order: buildings first (sorted), then index.json last.
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	// Move index.json to the end.
	ordered := make([]string, 0, len(names))
	for _, n := range names {
		if n != "index.json" {
			ordered = append(ordered, n)
		}
	}
	if _, ok := files["index.json"]; ok {
		ordered = append(ordered, "index.json")
	}

	parent := filepath.Dir(outDir)
	if parent == "" {
		parent = "."
	}
	if parent != "." && parent != "" {
		if err := os.MkdirAll(parent, 0o755); err != nil {
			return fmt.Errorf("create output parent directory: %w", err)
		}
	}

	staging, err := os.MkdirTemp(parent, ".staging-*")
	if err != nil {
		return fmt.Errorf("create staging directory: %w", err)
	}
	cleanupStaging := func() {
		_ = os.RemoveAll(staging)
	}

	for _, name := range ordered {
		content := files[name]
		stagePath := filepath.Join(staging, name)
		if err := os.MkdirAll(filepath.Dir(stagePath), 0o755); err != nil {
			cleanupStaging()
			return fmt.Errorf("create staging subdirectory for %s: %w", name, err)
		}
		if err := os.WriteFile(stagePath, content, 0o644); err != nil {
			cleanupStaging()
			return fmt.Errorf("write staging file %s: %w", name, err)
		}
	}

	// Everything staged successfully; now move into place.
	if err := os.MkdirAll(filepath.Join(outDir, "buildings"), 0o755); err != nil {
		cleanupStaging()
		return fmt.Errorf("create output buildings directory: %w", err)
	}
	for _, name := range ordered {
		src := filepath.Join(staging, name)
		dst := filepath.Join(outDir, name)
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			cleanupStaging()
			return fmt.Errorf("create output directory for %s: %w", name, err)
		}
		if err := os.Rename(src, dst); err != nil {
			cleanupStaging()
			return fmt.Errorf("publish %s: %w", name, err)
		}
	}

	cleanupStaging()
	return nil
}

func marshalJSON(v any) ([]byte, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}
