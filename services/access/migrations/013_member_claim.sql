-- Member claims (Charter ADR 0012 design 8, B7): the Alcove mesh identity a device is bound to the
-- first time it asks for one. A device in use (not revoked or rejected) holds a mesh device id alone,
-- so one Alcove cannot carry two devices' membership; a device that left frees it for a new join.
ALTER TABLE devices ADD COLUMN mesh_device_id text;
ALTER TABLE devices ADD COLUMN mesh_public_key text;
CREATE UNIQUE INDEX devices_mesh_device_in_use ON devices(mesh_device_id)
  WHERE mesh_device_id IS NOT NULL AND state NOT IN ('revoked', 'rejected');
