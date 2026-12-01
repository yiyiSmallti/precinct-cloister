// Package syncclient talks to services/sync as a Cloister service acting on behalf of a user
// (Authorization: Bearer <service token>, X-Cloister-On-Behalf-Of: <org_user_id>).
package syncclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
)

type Client struct {
	Base     string
	Token    string
	HTTP     *http.Client
	blobPath string
}

// CodeSnapshotBlobs scopes the blob methods to a private code task. Workspace APIs retain their usual paths.
func (c *Client) CodeSnapshotBlobs(namespace string) *Client {
	scoped := *c
	scoped.blobPath = "/internal/v1/sync/code-snapshots/" + url.PathEscape(namespace) + "/blobs/"
	return &scoped
}

func (c *Client) blobURL(part string) string {
	if c.blobPath != "" {
		return c.blobPath + part
	}
	return "/v1/sync/blobs/" + part
}

// APIError is a non-2xx answer from sync (api#/$defs/error).
type APIError struct {
	Status  int
	Code    string         `json:"error"`
	Message string         `json:"message"`
	Current map[string]any `json:"current,omitempty"`
}

func (e *APIError) Error() string { return fmt.Sprintf("sync %d %s: %s", e.Status, e.Code, e.Message) }

type Entry struct {
	Path   string `json:"path"`
	Sha256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mode   *int   `json:"mode,omitempty"`
}

type Revision struct {
	WorkspaceID     string  `json:"workspace_id"`
	Revision        int     `json:"revision"`
	Parent          int     `json:"parent"`
	LeaseGeneration int     `json:"lease_generation"`
	Entries         []Entry `json:"entries"`
}

type StreamInfo struct {
	Length int64 `json:"length"`
}

type Lease struct {
	Resource   string         `json:"resource"`
	Generation int            `json:"generation"`
	Holder     map[string]any `json:"holder"`
	State      string         `json:"state"`
	LeaseToken string         `json:"lease_token,omitempty"`
}

func (c *Client) do(ctx context.Context, user, method, path string, body io.Reader, ctype string, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, c.Base+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("X-Cloister-On-Behalf-Of", user)
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	hc := c.HTTP
	if hc == nil {
		hc = http.DefaultClient
	}
	res, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		e := &APIError{Status: res.StatusCode}
		_ = json.NewDecoder(res.Body).Decode(e)
		return e
	}
	if w, ok := out.(io.Writer); ok {
		_, err = io.Copy(w, res.Body)
		return err
	}
	if out != nil {
		return json.NewDecoder(res.Body).Decode(out)
	}
	return nil
}

func (c *Client) json(ctx context.Context, user, method, path string, in, out any) error {
	var body io.Reader
	ctype := ""
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body, ctype = bytes.NewReader(b), "application/json"
	}
	return c.do(ctx, user, method, path, body, ctype, out)
}

func (c *Client) Revision(ctx context.Context, user, ws string, n int) (*Revision, error) {
	var r Revision
	err := c.json(ctx, user, "GET", fmt.Sprintf("/v1/sync/workspaces/%s/revisions/%d", url.PathEscape(ws), n), nil, &r)
	return &r, err
}

// Latest returns the workspace's newest revision number, 0 when it has none.
func (c *Client) Latest(ctx context.Context, user, ws string) (int, error) {
	var r Revision
	err := c.json(ctx, user, "GET", fmt.Sprintf("/v1/sync/workspaces/%s/revisions/latest", url.PathEscape(ws)), nil, &r)
	var ae *APIError
	if errors.As(err, &ae) && ae.Status == 404 {
		return 0, nil
	}
	return r.Revision, err
}

func (c *Client) Commit(ctx context.Context, user, ws, leaseToken string, parent int, entries []Entry) (*Revision, error) {
	var r Revision
	err := c.json(ctx, user, "POST", fmt.Sprintf("/v1/sync/workspaces/%s/revisions", url.PathEscape(ws)),
		map[string]any{"lease_token": leaseToken, "parent": parent, "entries": entries}, &r)
	return &r, err
}

func (c *Client) Missing(ctx context.Context, user string, shas []string) ([]string, error) {
	var out struct {
		Missing []string `json:"missing"`
	}
	if len(shas) == 0 {
		return nil, nil
	}
	err := c.json(ctx, user, "POST", c.blobURL("missing"), map[string]any{"sha256": shas}, &out)
	return out.Missing, err
}

func (c *Client) PutBlob(ctx context.Context, user, sha string, body io.Reader) error {
	return c.do(ctx, user, "PUT", c.blobURL(sha), body, "application/octet-stream", nil)
}

func (c *Client) GetBlob(ctx context.Context, user, sha string, w io.Writer) error {
	return c.do(ctx, user, "GET", c.blobURL(sha), nil, "", w)
}

func (c *Client) Stream(ctx context.Context, user, ws, stream string) (*StreamInfo, error) {
	var s StreamInfo
	err := c.json(ctx, user, "GET", fmt.Sprintf("/v1/sync/workspaces/%s/streams/%s", url.PathEscape(ws), url.PathEscape(stream)), nil, &s)
	return &s, err
}

func (c *Client) Append(ctx context.Context, user, ws, stream, leaseToken string, offset int64, data []byte) error {
	q := url.Values{"offset": {strconv.FormatInt(offset, 10)}, "lease_token": {leaseToken}}
	return c.do(ctx, user, "POST", fmt.Sprintf("/v1/sync/workspaces/%s/streams/%s?%s", url.PathEscape(ws), url.PathEscape(stream), q.Encode()),
		bytes.NewReader(data), "application/octet-stream", nil)
}

func (c *Client) Transfer(ctx context.Context, user, resource, leaseToken string, to map[string]string) (*Lease, error) {
	var l Lease
	err := c.json(ctx, user, "POST", fmt.Sprintf("/v1/leases/%s/transfer", url.PathEscape(resource)),
		map[string]any{"lease_token": leaseToken, "to": to}, &l)
	return &l, err
}

func (c *Client) Renew(ctx context.Context, user, resource, leaseToken string) (*Lease, error) {
	var l Lease
	err := c.json(ctx, user, "POST", fmt.Sprintf("/v1/leases/%s/renew", url.PathEscape(resource)), map[string]any{"lease_token": leaseToken}, &l)
	return &l, err
}

func projectPath(project string) string {
	id := url.PathEscape(project)
	return "/internal/v1/sync/projects/" + id + "/workspaces/" + id
}

func (c *Client) ProjectHead(ctx context.Context, project string) (int, string, error) {
	var head struct {
		Revision int    `json:"revision"`
		Class    string `json:"data_class"`
	}
	err := c.json(ctx, "", "GET", projectPath(project)+"/head", nil, &head)
	return head.Revision, head.Class, err
}

func proposalQuery(p *spec.ProjectProposal) string {
	return url.Values{
		"issue_id": {p.IssueID}, "task_id": {p.TaskID}, "assignment_id": {p.AssignmentID},
		"run": {strconv.Itoa(p.Run)}, "round": {strconv.Itoa(p.Round)},
	}.Encode()
}

func (c *Client) FindProjectProposal(ctx context.Context, p *spec.ProjectProposal) (*spec.ProjectProposal, error) {
	var out spec.ProjectProposal
	err := c.json(ctx, "", "GET", projectPath(p.ProjectID)+"/proposals?"+proposalQuery(p), nil, &out)
	return &out, err
}

func (c *Client) Propose(ctx context.Context, p *spec.ProjectProposal, entries []Entry) (*spec.ProjectProposal, error) {
	body := map[string]any{"issue_id": p.IssueID, "task_id": p.TaskID, "assignment_id": p.AssignmentID,
		"run": p.Run, "round": p.Round, "parent": p.Parent}
	if entries != nil {
		body["entries"] = entries
	}
	if p.ReportSeq > 0 {
		body["report_seq"] = p.ReportSeq
	}
	var out spec.ProjectProposal
	err := c.json(ctx, "", "POST", projectPath(p.ProjectID)+"/proposals", body, &out)
	return &out, err
}

func (c *Client) ProjectManifest(ctx context.Context, p *spec.ProjectProposal) ([]Entry, error) {
	var entries []Entry
	err := c.json(ctx, "", "GET", projectPath(p.ProjectID)+"/proposals/"+url.PathEscape(p.ProposalID)+"/manifest?"+proposalQuery(p), nil, &entries)
	return entries, err
}
