package tiss

import (
	"regexp"
	"strings"
	"time"
)

var tzSuffixRe = regexp.MustCompile(`(?i)(?:Z|[+-]\d{2}:?\d{2})$`)

// ViennaLocation loads Europe/Vienna (requires time/tzdata import by main/fetch for static binaries).
func ViennaLocation() (*time.Location, error) {
	return time.LoadLocation("Europe/Vienna")
}

// MustViennaLocation is like ViennaLocation but panics on error (tzdata should be embedded).
func MustViennaLocation() *time.Location {
	loc, err := ViennaLocation()
	if err != nil {
		panic(err)
	}
	return loc
}

// ScheduleDateInput formats t (in Europe/Vienna) as DD.MM.YYYY.
func ScheduleDateInput(t time.Time) string {
	loc, err := ViennaLocation()
	if err != nil {
		loc = time.UTC
	}
	return t.In(loc).Format("02.01.2006")
}

// FormatScheduleDate is an alias for ScheduleDateInput.
func FormatScheduleDate(t time.Time) string {
	return ScheduleDateInput(t)
}

var eventTimeLayouts = []string{
	time.RFC3339Nano,
	"2006-01-02T15:04:05-0700",
	"2006-01-02T15:04:05.999999999-0700",
	"2006-01-02T15:04Z07:00",
	"2006-01-02T15:04-0700",
	"2006-01-02T15:04:05Z07:00",
}

// ParseEventTime parses an event time requiring a tz suffix, like JS parseEventTime.
// Returns ok=false for missing suffix or unparsable values.
func ParseEventTime(value string) (time.Time, bool) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return time.Time{}, false
	}
	if !tzSuffixRe.MatchString(trimmed) {
		return time.Time{}, false
	}
	candidate := trimmed
	// Normalize trailing lowercase z to uppercase Z for Go layouts.
	if strings.HasSuffix(candidate, "z") {
		candidate = candidate[:len(candidate)-1] + "Z"
	}
	for _, layout := range eventTimeLayouts {
		if ts, err := time.Parse(layout, candidate); err == nil {
			return ts, true
		}
	}
	// time.Parse with RFC3339Nano handles "Z" and "+01:00"; try generic RFC3339 as fallback.
	if ts, err := time.Parse(time.RFC3339, candidate); err == nil {
		return ts, true
	}
	return time.Time{}, false
}
