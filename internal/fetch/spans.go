package fetch

import (
	"encoding/json"
	"sort"
	"time"

	"tu-wien-free-room-finder/internal/tiss"
)

// Span is a [start,end,type] epoch-second interval marshaled as a JSON array.
type Span struct {
	Start int64
	End   int64
	Type  string // "b" blocking, "l" roomTuLearn, "o" online
}

func (s Span) MarshalJSON() ([]byte, error) {
	return json.Marshal([]any{s.Start, s.End, s.Type})
}

// Interval is an epoch-second interval (used for holidays).
type Interval struct {
	Start int64
	End   int64
}

func mergeIntervals(in []Interval) []Interval {
	if len(in) == 0 {
		return []Interval{}
	}
	sorted := make([]Interval, len(in))
	copy(sorted, in)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Start != sorted[j].Start {
			return sorted[i].Start < sorted[j].Start
		}
		return sorted[i].End < sorted[j].End
	})
	merged := []Interval{sorted[0]}
	for _, cur := range sorted[1:] {
		last := &merged[len(merged)-1]
		if cur.Start <= last.End { // overlapping or touching
			if cur.End > last.End {
				last.End = cur.End
			}
		} else {
			merged = append(merged, cur)
		}
	}
	return merged
}

func mergeSpansByType(in []Span) []Span {
	if len(in) == 0 {
		return []Span{}
	}
	byType := map[string][]Interval{}
	for _, sp := range in {
		byType[sp.Type] = append(byType[sp.Type], Interval{Start: sp.Start, End: sp.End})
	}
	out := []Span{}
	for typ, ivs := range byType {
		for _, iv := range mergeIntervals(ivs) {
			out = append(out, Span{Start: iv.Start, End: iv.End, Type: typ})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Start != out[j].Start {
			return out[i].Start < out[j].Start
		}
		if out[i].Type != out[j].Type {
			return out[i].Type < out[j].Type
		}
		return out[i].End < out[j].End
	})
	return out
}

// ConvertRoomEvents converts events to spans + holidays per the decided spec.
// Returns failed=true if any blocking event has an invalid interval (unparsable or end<=start).
// Invalid learn/online/holiday events are dropped. Valid events are clipped to the horizon.
func ConvertRoomEvents(events []tiss.ScheduleEvent, horizonStart, horizonEnd time.Time) (spans []Span, holidays []Interval, failed bool) {
	candidateSpans := []Span{}
	candidateHolidays := []Interval{}

	for _, ev := range events {
		classification := tiss.ClassifyEvent(ev)
		start, okStart := tiss.ParseEventTime(ev.Start)
		end, okEnd := tiss.ParseEventTime(ev.End)
		valid := okStart && okEnd && end.After(start)

		if !valid {
			if classification == "blocking" {
				return nil, nil, true
			}
			continue
		}

		cs := start
		if cs.Before(horizonStart) {
			cs = horizonStart
		}
		ce := end
		if ce.After(horizonEnd) {
			ce = horizonEnd
		}
		if !ce.After(cs) {
			continue
		}

		interval := Interval{Start: cs.Unix(), End: ce.Unix()}
		// Drop empties after epoch truncation as well (sub-second clipped intervals).
		if interval.End <= interval.Start && ce.Sub(cs) < time.Second {
			// Still a valid span if sub-second? epoch-sec schema would be empty; drop.
			continue
		}
		if interval.End <= interval.Start {
			continue
		}

		switch classification {
		case "blocking":
			candidateSpans = append(candidateSpans, Span{Start: interval.Start, End: interval.End, Type: "b"})
		case "roomTuLearn":
			candidateSpans = append(candidateSpans, Span{Start: interval.Start, End: interval.End, Type: "l"})
		case "online":
			candidateSpans = append(candidateSpans, Span{Start: interval.Start, End: interval.End, Type: "o"})
		case "holiday":
			candidateHolidays = append(candidateHolidays, interval)
		}
	}

	spans = mergeSpansByType(candidateSpans)
	holidays = mergeIntervals(candidateHolidays)
	if spans == nil {
		spans = []Span{}
	}
	if holidays == nil {
		holidays = []Interval{}
	}
	return spans, holidays, false
}

// ConvertEventsToSpans is an alias for ConvertRoomEvents.
func ConvertEventsToSpans(events []tiss.ScheduleEvent, horizonStart, horizonEnd time.Time) ([]Span, []Interval, bool) {
	return ConvertRoomEvents(events, horizonStart, horizonEnd)
}

// MergeHolidays merges global holiday intervals (overlapping/touching), sorted by start.
func MergeHolidays(in []Interval) []Interval {
	return mergeIntervals(in)
}
