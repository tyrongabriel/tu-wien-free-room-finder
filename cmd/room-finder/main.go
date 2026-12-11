package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	_ "time/tzdata"

	"tu-wien-free-room-finder/internal/fetch"
	"tu-wien-free-room-finder/internal/tiss"
)

var version = "dev"

func main() {
	var (
		out            string
		workers        int
		throttle       time.Duration
		days           int
		requestTimeout time.Duration
		baseURL        string
		onlyBuildings  string
		showVersion    bool
	)
	flag.StringVar(&out, "out", "docs/data", "output directory")
	flag.IntVar(&workers, "workers", 2, "number of room-check workers")
	flag.DurationVar(&throttle, "throttle", 200*time.Millisecond, "minimum interval between request starts (e.g. 200ms)")
	flag.IntVar(&days, "days", 30, "horizon length in days, starting today (Europe/Vienna)")
	flag.DurationVar(&requestTimeout, "request-timeout", 15*time.Second, "per-request timeout (e.g. 15s)")
	flag.StringVar(&baseURL, "base-url", tiss.DefaultBaseURL, "TISS base URL")
	flag.StringVar(&onlyBuildings, "only-buildings", "", "comma-separated building codes to process (empty = all)")
	flag.BoolVar(&showVersion, "version", false, "print version and exit")
	flag.Parse()

	if showVersion {
		fmt.Println(version)
		return
	}

	if workers < 1 {
		fmt.Fprintln(os.Stderr, "error: -workers must be at least 1")
		os.Exit(2)
	}
	if days < 1 {
		fmt.Fprintln(os.Stderr, "error: -days must be at least 1")
		os.Exit(2)
	}
	if throttle < 0 {
		fmt.Fprintln(os.Stderr, "error: -throttle must not be negative")
		os.Exit(2)
	}
	if requestTimeout <= 0 {
		fmt.Fprintln(os.Stderr, "error: -request-timeout must be positive")
		os.Exit(2)
	}

	var only []string
	if strings.TrimSpace(onlyBuildings) != "" {
		for _, code := range strings.Split(onlyBuildings, ",") {
			code = strings.TrimSpace(code)
			if code != "" {
				only = append(only, code)
			}
		}
	}

	client := tiss.NewClient(tiss.Config{
		BaseURL:  baseURL,
		Throttle: throttle,
		Timeout:  requestTimeout,
	})
	logger := log.New(os.Stderr, "", log.LstdFlags)

	result, err := fetch.Run(context.Background(), fetch.Config{
		OutDir:        out,
		Workers:       workers,
		Days:          days,
		OnlyBuildings: only,
		Logger:        logger,
		Client:        client,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}

	fmt.Printf("Wrote output to %s\n", result.OutDir)
	fmt.Printf("Buildings: %d\n", result.Stats.Buildings)
	fmt.Printf("Rooms total: %d\n", result.Stats.RoomsTotal)
	fmt.Printf("Rooms active: %d\n", result.Stats.RoomsActive)
	fmt.Printf("Rooms emitted: %d\n", result.Stats.RoomsEmitted)
	fmt.Printf("Rooms failed: %d\n", result.Stats.RoomsFailed)
	fmt.Printf("Horizon: %s to %s (Europe/Vienna)\n", result.HorizonStart.UTC().Format(time.RFC3339), result.HorizonEnd.UTC().Format(time.RFC3339))
}
