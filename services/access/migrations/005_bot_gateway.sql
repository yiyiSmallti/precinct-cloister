-- gateway_tokens for the member's daily bot on a device (POST /v1/access/bot-gateway-token): no workspace.
ALTER TABLE gateway_tokens ALTER COLUMN workspace_id DROP NOT NULL;
