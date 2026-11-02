-- Registered org workspaces (contracts 1.2.0): name and data class, per user namespace. The data class decides
-- gateway routing (access reads it when issuing a gateway_token). Revisions and streams do not require a row
-- here (compatible with 1.1 clients), but only registered workspaces are listed or can run locally.
CREATE TABLE IF NOT EXISTS org_workspaces (
  org_user_id  text NOT NULL,
  workspace_id text NOT NULL,
  name         text NOT NULL,
  data_class   text NOT NULL CHECK (data_class IN ('public', 'internal', 'confidential')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, workspace_id)
);
