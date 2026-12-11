package tiss

import (
	"encoding/json"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var (
	entityRe         = regexp.MustCompile(`(?i)&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);`)
	tagRe            = regexp.MustCompile(`<[^>]*>`)
	whitespaceRe     = regexp.MustCompile(`\s+`)
	inputTagRe       = regexp.MustCompile(`(?i)<input\b[^>]*>`)
	selectBlockRe    = regexp.MustCompile(`(?i)<select\b[^>]*>[\s\S]*?</select>`)
	optionRe         = regexp.MustCompile(`(?i)<option\b([^>]*)>([\s\S]*?)</option>`)
	roomRowRe        = regexp.MustCompile(`(?i)<tr\b[^>]*\bdata-ri\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>([\s\S]*?)</tr>`)
	roomRowOpenRe    = regexp.MustCompile(`(?i)<tr\b[^>]*\bdata-ri\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>`)
	tdRe             = regexp.MustCompile(`(?i)<td\b[^>]*>([\s\S]*?)</td>`)
	aTagRe           = regexp.MustCompile(`(?i)<a\b[^>]*>`)
	roomCodeRe       = regexp.MustCompile(`(?i)[?&]roomCode=([^&]*)`)
	loadingTitleRe   = regexp.MustCompile(`(?i)<title>\s*Loading\.\.\.\s*</title>`)
	titleRe          = regexp.MustCompile(`(?i)<title>([\s\S]*?)</title>`)
	notFoundRoomRe   = regexp.MustCompile(`(?i)Raum nicht gefunden`)
	validRoomTitleRe = regexp.MustCompile(`(?i)^Raumbelegung\s*-\s*\S[\s\S]*\|\s*TU Wien$`)
	cdataRe          = regexp.MustCompile(`(?s)^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$`)
)

func escapeRegExp(s string) string {
	return regexp.QuoteMeta(s)
}

// DecodeEntities mirrors the JS decodeEntities (amp/lt/gt/quot/apos/nbsp, decimal and hex numeric).
func DecodeEntities(value string) string {
	return entityRe.ReplaceAllStringFunc(value, func(entity string) string {
		// strip & and ;
		code := entity[1 : len(entity)-1]
		lower := strings.ToLower(code)
		if strings.HasPrefix(lower, "#x") {
			n, err := strconv.ParseInt(lower[2:], 16, 32)
			if err != nil || n < 0 || n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF) {
				return entity
			}
			return string(rune(n))
		}
		if strings.HasPrefix(lower, "#") {
			n, err := strconv.ParseInt(lower[1:], 10, 32)
			if err != nil || n < 0 || n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF) {
				return entity
			}
			return string(rune(n))
		}
		switch lower {
		case "amp":
			return "&"
		case "lt":
			return "<"
		case "gt":
			return ">"
		case "quot":
			return "\""
		case "apos":
			return "'"
		case "nbsp":
			return " "
		}
		return entity
	})
}

// CleanText mirrors JS cleanText.
func CleanText(html string) string {
	s := tagRe.ReplaceAllString(html, " ")
	s = DecodeEntities(s)
	s = strings.ReplaceAll(s, "\u00a0", " ")
	s = whitespaceRe.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

func getAttr(tag, name string) (string, bool) {
	re := regexp.MustCompile(`(?i)(?:^|\s)` + escapeRegExp(name) + `\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	m := re.FindStringSubmatch(tag)
	if m == nil {
		return "", false
	}
	// Determine which alternative matched via SubmatchIndex ("" can mean unmatched or empty value).
	idx := re.FindStringSubmatchIndex(tag)
	if idx == nil {
		return "", false
	}
	// idx pairs: 0,1 full; 2,3 group1; 4,5 group2
	if idx[2] >= 0 {
		return m[1], true
	}
	if idx[4] >= 0 {
		return m[2], true
	}
	return "", false
}

func stripCdata(value string) string {
	m := cdataRe.FindStringSubmatch(value)
	if m != nil {
		return m[1]
	}
	return value
}

// IsLoading reports whether html is the TISS loading page.
func IsLoading(html string) bool {
	return loadingTitleRe.MatchString(html)
}

// ExtractViewState returns the ViewState value or "" if none.
func ExtractViewState(htmlOrXML string) string {
	for _, tag := range inputTagRe.FindAllString(htmlOrXML, -1) {
		nameVal, hasName := getAttr(tag, "name")
		idVal, hasID := getAttr(tag, "id")
		matched := false
		if hasName && nameVal == "jakarta.faces.ViewState" {
			matched = true
		}
		if hasID && strings.Contains(idVal, "jakarta.faces.ViewState") {
			matched = true
		}
		if matched {
			if v, ok := getAttr(tag, "value"); ok {
				return DecodeEntities(v)
			}
		}
	}

	pattern := `<update\b[^>]*\bid\s*=\s*["'][^"']*` + escapeRegExp("jakarta.faces.ViewState") + `[^"']*["'][^>]*>([\s\S]*?)</update>`
	re := regexp.MustCompile(`(?i)` + pattern)
	if m := re.FindStringSubmatch(htmlOrXML); m != nil {
		return DecodeEntities(strings.TrimSpace(stripCdata(m[1])))
	}
	return ""
}

// Building is a building option.
type Building struct {
	Code string `json:"code"`
	Name string `json:"name"`
}

// ParseBuildingOptions extracts building options from the select page.
func ParseBuildingOptions(html string) ([]Building, error) {
	for _, block := range selectBlockRe.FindAllString(html, -1) {
		idx := strings.Index(block, ">")
		if idx < 0 {
			continue
		}
		openTag := block[:idx+1]
		if !strings.Contains(openTag, "filterForm:roomFilter:selectBuildingLb") {
			continue
		}
		buildings := []Building{}
		for _, opt := range optionRe.FindAllStringSubmatch(block, -1) {
			attrs := opt[1]
			rawValue, ok := getAttr(attrs, "value")
			if !ok || strings.TrimSpace(rawValue) == "" {
				continue
			}
			buildings = append(buildings, Building{
				Code: DecodeEntities(strings.TrimSpace(rawValue)),
				Name: CleanText(opt[2]),
			})
		}
		return buildings, nil
	}
	return nil, newUpstreamError(0, false, true, nil, "TISS building select was not found")
}

// ExtractRoomCode extracts roomCode from an href like JS.
func ExtractRoomCode(href string) (string, bool) {
	m := roomCodeRe.FindStringSubmatch(href)
	if m == nil {
		return "", false
	}
	raw := strings.ReplaceAll(m[1], "+", " ")
	if decoded, err := url.QueryUnescape(raw); err == nil {
		return decoded, true
	}
	return raw, true
}

// Room mirrors the JS RoomRow.
type Room struct {
	Code         string `json:"code"`
	Name         string `json:"name"`
	Capacity     int    `json:"capacity"`
	Institute    string `json:"institute"`
	Mode         string `json:"mode"`
	Status       string `json:"status"`
	BuildingName string `json:"buildingName"`
	Address      string `json:"address"`
	RoomNumber   string `json:"roomNumber"`
}

// ParseRoomRows extracts rooms from a search/pagination (partial) response.
func ParseRoomRows(xmlOrHTML string) ([]Room, error) {
	rooms := []Room{}
	seen := make(map[string]bool)
	foundRow := false

	for _, rowMatch := range roomRowRe.FindAllStringSubmatch(xmlOrHTML, -1) {
		foundRow = true
		rowContent := rowMatch[1]
		var cells []string
		for _, cell := range tdRe.FindAllStringSubmatch(rowContent, -1) {
			cells = append(cells, cell[1])
		}
		if len(cells) < 8 {
			continue
		}
		linkTag := aTagRe.FindString(cells[0])
		if linkTag == "" {
			continue
		}
		href, ok := getAttr(linkTag, "href")
		if !ok || href == "" {
			continue
		}
		code, ok := ExtractRoomCode(DecodeEntities(href))
		if !ok || code == "" || seen[code] {
			continue
		}
		capacityDigits := digitsOnly(CleanText(cells[1]))
		capacity := 0
		if capacityDigits != "" {
			if n, err := strconv.Atoi(capacityDigits); err == nil {
				capacity = n
			}
		}
		roomNumber := CleanText(cells[7])
		if roomNumber == "" {
			roomNumber = code
		}
		seen[code] = true
		rooms = append(rooms, Room{
			Code:         code,
			Name:         CleanText(cells[0]),
			Capacity:     capacity,
			Institute:    CleanText(cells[2]),
			Mode:         CleanText(cells[3]),
			Status:       CleanText(cells[4]),
			BuildingName: CleanText(cells[5]),
			Address:      CleanText(cells[6]),
			RoomNumber:   roomNumber,
		})
	}

	if !foundRow && !strings.Contains(xmlOrHTML, "tableForm:roomTbl") {
		return nil, newUpstreamError(0, false, true, nil, "TISS room table was not found")
	}
	return rooms, nil
}

func digitsOnly(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// CountRoomRows counts <tr data-ri=...> opening tags.
func CountRoomRows(xmlOrHTML string) int {
	return len(roomRowOpenRe.FindAllString(xmlOrHTML, -1))
}

// ExtractUpdateContent returns the content of <update id="...suffix..."> and whether it was found.
func ExtractUpdateContent(xml, idSuffix string) (string, bool) {
	pattern := `<update\b[^>]*\bid\s*=\s*["'][^"']*` + escapeRegExp(idSuffix) + `["'][^>]*>([\s\S]*?)</update>`
	re := regexp.MustCompile(`(?i)` + pattern)
	m := re.FindStringSubmatch(xml)
	if m == nil {
		// also try variant allowing suffix with trailing chars (for ViewState)
		pattern2 := `<update\b[^>]*\bid\s*=\s*["'][^"']*` + escapeRegExp(idSuffix) + `[^"']*["'][^>]*>([\s\S]*?)</update>`
		re2 := regexp.MustCompile(`(?i)` + pattern2)
		m = re2.FindStringSubmatch(xml)
		if m == nil {
			return "", false
		}
	}
	return strings.TrimSpace(stripCdata(m[1])), true
}

// ScheduleEvent mirrors one calendar event (title/start/end/classNames strings).
type ScheduleEvent struct {
	Title      string `json:"title"`
	Start      string `json:"start"`
	End        string `json:"end"`
	ClassNames string `json:"classNames"`
	AllDay     bool   `json:"allDay"`
}

// UnmarshalJSON tolerates classNames as string or []string, and start/end/title as numbers/null gracefully.
func (e *ScheduleEvent) UnmarshalJSON(data []byte) error {
	var raw struct {
		Title      json.RawMessage `json:"title"`
		Start      json.RawMessage `json:"start"`
		End        json.RawMessage `json:"end"`
		ClassNames json.RawMessage `json:"classNames"`
		AllDay     bool            `json:"allDay"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	e.AllDay = raw.AllDay
	e.Title = rawToStringLoose(raw.Title)
	e.Start = rawToStringLoose(raw.Start)
	e.End = rawToStringLoose(raw.End)
	e.ClassNames = rawClassNames(raw.ClassNames)
	return nil
}

func rawToStringLoose(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	// number/bool: keep literal (ParseEventTime will reject it like JS non-string handling)
	return string(raw)
}

func rawClassNames(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var arr []string
	if err := json.Unmarshal(raw, &arr); err == nil {
		return strings.Join(arr, " ")
	}
	// array of non-strings or other: fall back to literal? treat as empty-ish token
	return string(raw)
}

// ParseScheduleEvents extracts events from the schedule update.
func ParseScheduleEvents(xml string) ([]ScheduleEvent, error) {
	content, ok := ExtractUpdateContent(xml, "calendarForm:schedule")
	if !ok {
		return nil, newUpstreamError(0, false, true, nil, "TISS schedule update was not found")
	}
	var payload struct {
		Events json.RawMessage `json:"events"`
	}
	if err := json.Unmarshal([]byte(content), &payload); err != nil {
		return nil, newUpstreamError(0, false, true, err, "TISS schedule JSON was malformed: %v", err)
	}
	if len(payload.Events) == 0 || string(payload.Events) == "null" {
		return nil, newUpstreamError(0, false, true, nil, "TISS schedule response did not contain an events array")
	}
	var events []ScheduleEvent
	if err := json.Unmarshal(payload.Events, &events); err != nil {
		return nil, newUpstreamError(0, false, true, err, "TISS schedule response did not contain an events array: %v", err)
	}
	if events == nil {
		events = []ScheduleEvent{}
	}
	return events, nil
}

// ClassifyEvent classifies an event exactly like JS.
func ClassifyEvent(event ScheduleEvent) string {
	classes := make(map[string]bool)
	for _, name := range strings.Fields(strings.TrimSpace(event.ClassNames)) {
		classes[name] = true
	}
	roomTuLearnClass := classes["event_room_tu_learn"]
	if roomTuLearnClass {
		for name := range classes {
			if name != "event_room_tu_learn" && name != "no_attendance" {
				roomTuLearnClass = false
				break
			}
		}
	}
	roomTuLearnTitle := event.Title == "roomTUlearn" && len(classes) == 0

	if roomTuLearnClass || roomTuLearnTitle {
		return "roomTuLearn"
	}
	if classes["no_attendance"] {
		return "online"
	}
	if len(classes) == 1 && classes["holiday"] {
		return "holiday"
	}
	return "blocking"
}
