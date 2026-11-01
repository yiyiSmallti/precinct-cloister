// Package api is the orchestrator's internal HTTP API (bothost → orchestrator; the public /v1/tasks
// endpoints in contracts/v1/api.md are served by bothost on top of it). Every call carries the shared
// Cloister service token.
package api

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/orch"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/store"
)

type API struct {
	M            *orch.Manager
	St           *store.Store
	ServiceToken string
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	var oe *orch.Error
	if errors.As(err, &oe) {
		writeJSON(w, oe.Status, map[string]string{"error": oe.Code, "message": oe.Msg})
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal", "message": err.Error()})
}

func (a *API) auth(next http.HandlerFunc) http.HandlerFunc {
	want := []byte("Bearer " + a.ServiceToken)
	return func(w http.ResponseWriter, r *http.Request) {
		if a.ServiceToken == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), want) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized", "message": "service token required"})
			return
		}
		next(w, r)
	}
}

func decode(r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(nil, r.Body, 4<<20)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		return &orch.Error{Status: 400, Code: "invalid_request", Msg: "body: " + err.Error()}
	}
	return nil
}

func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/v1/health", func(w http.ResponseWriter, r *http.Request) {
		if err := a.St.DB.Ping(r.Context()); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]string{"status": "ok", "version": "1.0.0"})
	})
	mux.HandleFunc("POST /internal/v1/tasks", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Spec     spec.TaskSpec `json:"spec"`
			ReturnTo *spec.Holder  `json:"return_to"`
		}
		if err := decode(r, &body); err != nil {
			writeErr(w, err)
			return
		}
		t, err := a.M.Launch(r.Context(), body.Spec, body.ReturnTo)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 201, t.TaskState())
	}))
	mux.HandleFunc("GET /internal/v1/tasks/{id}", a.auth(func(w http.ResponseWriter, r *http.Request) {
		t, err := a.M.Task(r.Context(), r.PathValue("id"))
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, t.TaskState())
	}))
	mux.HandleFunc("GET /internal/v1/tasks/{id}/events", a.auth(func(w http.ResponseWriter, r *http.Request) {
		if _, err := a.M.Task(r.Context(), r.PathValue("id")); err != nil {
			writeErr(w, err)
			return
		}
		after, _ := strconv.Atoi(r.URL.Query().Get("after"))
		evs, err := a.St.Events(r.Context(), r.PathValue("id"), after, 1000)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, evs)
	}))
	mux.HandleFunc("POST /internal/v1/tasks/{id}/pause", a.auth(func(w http.ResponseWriter, r *http.Request) {
		sn, err := a.M.Pause(r.Context(), r.PathValue("id"))
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, sn)
	}))
	mux.HandleFunc("POST /internal/v1/tasks/{id}/resume", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			SnapshotID string `json:"snapshot_id"`
			LeaseToken string `json:"lease_token"`
			Tier       string `json:"tier"`
		}
		if err := decode(r, &body); err != nil {
			writeErr(w, err)
			return
		}
		t, err := a.M.Resume(r.Context(), r.PathValue("id"), body.SnapshotID, body.LeaseToken, body.Tier)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, t.TaskState())
	}))
	mux.HandleFunc("POST /internal/v1/tasks/{id}/cancel", a.auth(func(w http.ResponseWriter, r *http.Request) {
		t, err := a.M.Cancel(r.Context(), r.PathValue("id"))
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, t.TaskState())
	}))
	mux.HandleFunc("POST /internal/v1/tasks/{id}/input", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var msg json.RawMessage
		if err := decode(r, &msg); err != nil {
			writeErr(w, err)
			return
		}
		if err := a.M.Send(r.Context(), r.PathValue("id"), msg); err != nil {
			writeErr(w, err)
			return
		}
		w.WriteHeader(204)
	}))
	mux.HandleFunc("GET /internal/v1/snapshots/{id}", a.auth(func(w http.ResponseWriter, r *http.Request) {
		sn, _, err := a.St.GetSnapshot(r.Context(), r.PathValue("id"))
		if errors.Is(err, store.ErrNotFound) {
			writeJSON(w, 404, map[string]string{"error": "not_found", "message": "snapshot not found"})
			return
		} else if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, sn)
	}))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 404, map[string]string{"error": "not_found", "message": "no route " + r.Method + " " + r.URL.Path})
	})
	return mux
}
