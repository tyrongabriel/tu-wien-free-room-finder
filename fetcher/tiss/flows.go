package tiss

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"time"
)

// VerifyRoomPage validates a roomSchedule page like JS verifyRoomPage.
func VerifyRoomPage(html string) error {
	if IsLoading(html) {
		return newUpstreamError(0, false, true, nil, "TISS room page is still loading")
	}
	if notFoundRoomRe.MatchString(html) {
		return newUpstreamError(0, false, true, nil, "TISS room was not found")
	}
	if !strings.Contains(html, "calendarForm:schedule") {
		return newUpstreamError(0, false, true, nil, "TISS room page has no schedule component")
	}
	title := ""
	if m := titleRe.FindStringSubmatch(html); m != nil {
		title = CleanText(m[1])
	}
	if !validRoomTitleRe.MatchString(title) {
		return newUpstreamError(0, false, true, nil, "TISS room page title is invalid")
	}
	return nil
}

// SearchFields builds the room search POST fields exactly as JS searchFields.
func SearchFields(buildingCode, viewState, dswid string) Fields {
	return Fields{
		{Key: "filterForm:quickSearchTerm", Value: ""},
		{Key: "filterForm:roomFilter:minimumCapacity", Value: "0"},
		{Key: "filterForm:roomFilter:selectBuildingLb", Value: buildingCode},
		{Key: "filterForm:roomFilter:selectRoomLb", Value: ""},
		{Key: "filterForm_SUBMIT", Value: "1"},
		{Key: "jakarta.faces.behavior.event", Value: "action"},
		{Key: "jakarta.faces.partial.event", Value: "click"},
		{Key: "jakarta.faces.source", Value: "filterForm:roomFilter:searchButton"},
		{Key: "jakarta.faces.partial.ajax", Value: "true"},
		{Key: "filterForm", Value: "filterForm"},
		{Key: "jakarta.faces.partial.execute", Value: "filterForm:roomFilter filterForm:roomFilter:searchButton"},
		{Key: "jakarta.faces.partial.render", Value: "filterForm tableForm"},
		{Key: "filterForm:roomFilter:searchButton", Value: "Anzeigen"},
		{Key: "jakarta.faces.ViewState", Value: viewState},
		{Key: "jakarta.faces.ClientWindow", Value: dswid},
	}
}

// PaginationFields builds pagination POST fields exactly as JS paginationFields.
func PaginationFields(viewState, dswid string, first int) Fields {
	return Fields{
		{Key: "jakarta.faces.partial.ajax", Value: "true"},
		{Key: "jakarta.faces.source", Value: "tableForm:roomTbl"},
		{Key: "jakarta.faces.partial.execute", Value: "tableForm:roomTbl"},
		{Key: "jakarta.faces.partial.render", Value: "tableForm:roomTbl"},
		{Key: "tableForm:roomTbl", Value: "tableForm:roomTbl"},
		{Key: "tableForm:roomTbl_pagination", Value: "true"},
		{Key: "tableForm:roomTbl_first", Value: fmt.Sprintf("%d", first)},
		{Key: "tableForm:roomTbl_rows", Value: "30"},
		{Key: "tableForm:roomTbl_skipChildren", Value: "true"},
		{Key: "tableForm:roomTbl_encodeFeature", Value: "true"},
		{Key: "tableForm_SUBMIT", Value: "1"},
		{Key: "jakarta.faces.ViewState", Value: viewState},
		{Key: "jakarta.faces.ClientWindow", Value: dswid},
	}
}

func formatHorizonUTC(t time.Time) string {
	return t.UTC().Format(time.RFC3339)
}

// CheckRoomSchedule fetches schedule events for a room like JS checkRoomAvailability (without availability computation).
func CheckRoomSchedule(ctx context.Context, session *Session, room Room, building Building, horizonStart, horizonEnd time.Time, bootstrap bool) ([]ScheduleEvent, error) {
	if session == nil {
		return nil, newUpstreamError(0, false, true, nil, "TISS session is nil")
	}
	query := url.Values{}
	query.Set("roomCode", room.Code)

	var page Page
	var err error
	if bootstrap {
		page, err = session.Bootstrap(ctx, "/roomSchedule.xhtml", query)
	} else {
		page, err = session.Get(ctx, "/roomSchedule.xhtml", query)
	}
	if err != nil {
		return nil, err
	}

	if err := VerifyRoomPage(page.Text); err != nil {
		return nil, err
	}
	viewState := ExtractViewState(page.Text)
	if viewState == "" {
		viewState = session.ViewState()
	}
	if viewState == "" {
		return nil, newUpstreamError(0, false, true, nil, "TISS room page did not contain a ViewState")
	}
	session.SetViewState(viewState)

	fields := Fields{
		{Key: "jakarta.faces.partial.ajax", Value: "true"},
		{Key: "jakarta.faces.source", Value: "calendarForm:schedule"},
		{Key: "jakarta.faces.partial.execute", Value: "calendarForm:schedule"},
		{Key: "jakarta.faces.partial.render", Value: "calendarForm:schedule"},
		{Key: "calendarForm:schedule", Value: "calendarForm:schedule"},
		{Key: "calendarForm:schedule_event", Value: "true"},
		{Key: "calendarForm:schedule_start", Value: formatHorizonUTC(horizonStart)},
		{Key: "calendarForm:schedule_end", Value: formatHorizonUTC(horizonEnd)},
		{Key: "calendarForm:scheduleDate_input", Value: ScheduleDateInput(horizonStart)},
		{Key: "calendarForm:selectBuildingLb", Value: building.Code},
		{Key: "calendarForm:selectRoomLb", Value: room.Code},
		{Key: "calendarForm:schedule_view", Value: "timeGridWeek"},
		{Key: "calendarForm_SUBMIT", Value: "1"},
		{Key: "jakarta.faces.ViewState", Value: viewState},
		{Key: "jakarta.faces.ClientWindow", Value: session.Dswid()},
	}

	posted, err := session.PostForm(ctx, "/roomSchedule.xhtml", fields, page.URL)
	if err != nil {
		return nil, err
	}
	return ParseScheduleEvents(posted.Text)
}

// CheckRoomSchedule is a Client-method convenience wrapper.
func (c *Client) CheckRoomSchedule(ctx context.Context, session *Session, room Room, building Building, horizonStart, horizonEnd time.Time, bootstrap bool) ([]ScheduleEvent, error) {
	return CheckRoomSchedule(ctx, session, room, building, horizonStart, horizonEnd, bootstrap)
}

// FetchBuildings fetches the building list using a fresh session from c.
func (c *Client) FetchBuildings(ctx context.Context) ([]Building, error) {
	session := c.NewSession()
	page, err := session.Bootstrap(ctx, "/selectRoom.xhtml", url.Values{})
	if err != nil {
		return nil, err
	}
	return ParseBuildingOptions(page.Text)
}

// FetchBuildings fetches buildings using client c.
func FetchBuildings(ctx context.Context, c *Client) ([]Building, error) {
	if c == nil {
		c = NewClient(Config{})
	}
	return c.FetchBuildings(ctx)
}

// FetchRooms fetches all rooms for a building (with pagination) using a fresh session from c.
func (c *Client) FetchRooms(ctx context.Context, building Building) ([]Room, error) {
	session := c.NewSession()
	page, err := session.Bootstrap(ctx, "/selectRoom.xhtml", url.Values{})
	if err != nil {
		return nil, err
	}
	search, err := session.PostForm(ctx, "/selectRoom.xhtml", SearchFields(building.Code, session.ViewState(), session.Dswid()), page.URL)
	if err != nil {
		return nil, err
	}

	rooms, err := ParseRoomRows(search.Text)
	if err != nil {
		return nil, err
	}

	if CountRoomRows(search.Text) == 30 {
		first := 30
		for {
			resp, err := session.PostForm(ctx, "/selectRoom.xhtml", PaginationFields(session.ViewState(), session.Dswid(), first), page.URL)
			if err != nil {
				return nil, err
			}
			update, ok := ExtractUpdateContent(resp.Text, "tableForm:roomTbl")
			if !ok {
				return nil, newUpstreamError(0, false, true, nil, "TISS room pagination update was not found")
			}
			if strings.TrimSpace(update) == "" {
				break
			}
			pageRooms, err := ParseRoomRows(update)
			if err != nil {
				return nil, err
			}
			rowCount := CountRoomRows(update)
			rooms = append(rooms, pageRooms...)
			if rowCount < 30 {
				break
			}
			first += 30
		}
	}

	// Dedupe by code preserving order.
	unique := make([]Room, 0, len(rooms))
	seen := make(map[string]bool, len(rooms))
	for _, room := range rooms {
		if seen[room.Code] {
			continue
		}
		seen[room.Code] = true
		unique = append(unique, room)
	}
	return unique, nil
}

// FetchRooms fetches rooms for building using client c.
func FetchRooms(ctx context.Context, c *Client, building Building) ([]Room, error) {
	if c == nil {
		c = NewClient(Config{})
	}
	return c.FetchRooms(ctx, building)
}
