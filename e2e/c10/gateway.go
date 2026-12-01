// C10 starts the same UDS gateway and uses the same Ed25519 issuer as the orchestrator.
package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"time"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/gateway"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/tokens"
)

func main() {
	if len(os.Args) == 3 && os.Args[1] == "serve" {
		up, _ := url.Parse("http://127.0.0.1:8080")
		g, err := gateway.Start("/bus/api.sock", os.Args[2], gateway.Upstreams{"cloister": up, "project": up})
		if err != nil {
			panic(err)
		}
		defer g.Close()
		fmt.Println("ready")
		select {}
	}
	var input struct {
		PEM    string
		Claims tokens.Claims
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		panic(err)
	}
	issuer, err := tokens.LoadIssuer(input.PEM)
	if err != nil {
		panic(err)
	}
	issued, _ := issuer.Issue(input.Claims, 10*time.Minute)
	fmt.Print(issued)
}
