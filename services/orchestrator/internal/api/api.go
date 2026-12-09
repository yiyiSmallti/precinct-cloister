// Package api is the orchestrator's internal HTTP API (bothost → orchestrator; the public /v1/tasks
// endpoints in contracts/v1/api.md are served by bothost on top of it). Every call carries the shared
// Cloister service token.
package api

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"strconv"
	"strings"
	"time"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/daily"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/orch"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/store"
)

type API struct {
	M            *orch.Manager
	D            *daily.Manager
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
		// Optional body {"expected_run": n}: pause only if the task is still in that run (the watchdog sends it).
		var body struct {
			ExpectedRun int `json:"expected_run"`
		}
		if r.ContentLength != 0 {
			if err := decode(r, &body); err != nil {
				writeErr(w, err)
				return
			}
		}
		sn, err := a.M.Pause(r.Context(), r.PathValue("id"), body.ExpectedRun)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, sn)
	}))
	mux.HandleFunc("POST /internal/v1/tasks/{id}/project/propose", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var body spec.ProjectCheckpoint
		if err := decode(r, &body); err != nil {
			writeErr(w, err)
			return
		}
		p, err := a.M.ProposeProject(r.Context(), r.PathValue("id"), body)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 201, p)
	}))
	restartProject := func(resumeOnly bool) http.HandlerFunc {
		return a.auth(func(w http.ResponseWriter, r *http.Request) {
			var body spec.ProjectCheckpoint
			if err := decode(r, &body); err != nil {
				writeErr(w, err)
				return
			}
			task, err := a.M.RebaseProject(r.Context(), r.PathValue("id"), body, resumeOnly)
			if err != nil {
				writeErr(w, err)
				return
			}
			writeJSON(w, 200, task.TaskState())
		})
	}
	mux.HandleFunc("POST /internal/v1/tasks/{id}/project/rebase", restartProject(false))
	mux.HandleFunc("POST /internal/v1/tasks/{id}/project/resume", restartProject(true))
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
	// Daily runners (bothost wake and delivery): one per user, started on demand, ended by the bot host.
	dailyUser := func(w http.ResponseWriter, r *http.Request) (string, bool) {
		u := r.PathValue("user")
		if !store.ValidID(u) {
			writeErr(w, &orch.Error{Status: 400, Code: "invalid_request", Msg: "org_user_id is not a valid id"})
			return "", false
		}
		return u, true
	}
	mux.HandleFunc("GET /internal/v1/daily/{user}", a.auth(func(w http.ResponseWriter, r *http.Request) {
		if u, ok := dailyUser(w, r); ok {
			writeJSON(w, 200, a.D.State(u))
		}
	}))
	mux.HandleFunc("POST /internal/v1/daily/{user}", a.auth(func(w http.ResponseWriter, r *http.Request) {
		u, ok := dailyUser(w, r)
		if !ok {
			return
		}
		var body struct {
			OrgID      string `json:"org_id"`
			DshVersion string `json:"dsh_version"`
			LeaseToken string `json:"lease_token"`
		}
		if err := decode(r, &body); err != nil {
			writeErr(w, err)
			return
		}
		if !store.ValidID(body.OrgID) || body.DshVersion == "" {
			writeErr(w, &orch.Error{Status: 400, Code: "invalid_request", Msg: "org_id and dsh_version are required"})
			return
		}
		rn, err := a.D.Ensure(r.Context(), u, body.OrgID, body.DshVersion, body.LeaseToken)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, rn)
	}))
	mux.HandleFunc("DELETE /internal/v1/daily/{user}", a.auth(func(w http.ResponseWriter, r *http.Request) {
		u, ok := dailyUser(w, r)
		if !ok {
			return
		}
		// ?purge=1: the member left; stop the runner and delete their bot workspace.
		stop := a.D.Stop
		if r.URL.Query().Get("purge") == "1" {
			stop = a.D.Purge
		}
		if err := stop(context.Background(), u); err != nil {
			writeErr(w, err)
			return
		}
		w.WriteHeader(204)
	}))
	// The member's bot workspace as a gzipped tar (exported before it is destroyed); 404 when there is none.
	mux.HandleFunc("GET /internal/v1/daily/{user}/export", a.auth(func(w http.ResponseWriter, r *http.Request) {
		u, ok := dailyUser(w, r)
		if !ok {
			return
		}
		var buf bytes.Buffer
		found, err := a.D.Export(u, &buf)
		if err != nil {
			writeErr(w, err)
			return
		}
		if !found {
			writeErr(w, &orch.Error{Status: 404, Code: "not_found", Msg: "no bot workspace"})
			return
		}
		w.Header().Set("Content-Type", "application/gzip")
		w.WriteHeader(200)
		_, _ = w.Write(buf.Bytes())
	}))
	mux.HandleFunc("/internal/v1/tasks/{id}/preview/{rest...}", a.auth(a.servePreview))
	mux.HandleFunc("/internal/v1/tasks/{id}/preview", a.auth(a.servePreview))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 404, map[string]string{"error": "not_found", "message": "no route " + r.Method + " " + r.URL.Path})
	})
	return mux
}

// servePreview proxies controlled inbound HTTP preview requests into a running task's
// Unix socket (/run/cloister/gw/preview.sock inside the sandbox). The sandbox remains
// loopback-only with no outbound network and no external debug ports.
func (a *API) servePreview(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sockPath, err := a.M.PreviewSocket(id)
	if err != nil {
		writeErr(w, err)
		return
	}
	prefix := "/internal/v1/tasks/" + id + "/preview"
	targetPath := strings.TrimPrefix(r.URL.Path, prefix)
	if targetPath == "" {
		targetPath = "/"
	}
	if !strings.HasPrefix(targetPath, "/") {
		targetPath = "/" + targetPath
	}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sockPath)
		},
		DisableKeepAlives:     true,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	defer tr.CloseIdleConnections()
	proxy := &httputil.ReverseProxy{
		Transport: tr,
		Director: func(req *http.Request) {
			req.URL.Scheme = "http"
			req.URL.Host = "sandbox.preview"
			req.URL.Path = targetPath
			req.URL.RawPath = ""
			// Never forward internal Cloister service credentials into the sandbox.
			req.Header.Del("Authorization")
		},
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, proxyErr error) {
			writeJSON(rw, http.StatusBadGateway, map[string]string{
				"error":   "preview_bad_gateway",
				"message": proxyErr.Error(),
			})
		},
	}
	proxy.ServeHTTP(w, r)
}
