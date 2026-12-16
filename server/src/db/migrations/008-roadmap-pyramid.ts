export const version = 8;
export const name = 'roadmap-pyramid';
export const sql = String.raw`
CREATE TABLE roadmap_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  title TEXT NOT NULL,
  vision TEXT NOT NULL DEFAULT '',
  seeded INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE roadmap_layers (
  id TEXT PRIMARY KEY,
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#3b82f6'
);

CREATE INDEX roadmap_layers_level ON roadmap_layers(level);

CREATE TABLE roadmap_blocks (
  id TEXT PRIMARY KEY,
  layer_id TEXT NOT NULL REFERENCES roadmap_layers(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  manual_status TEXT NOT NULL DEFAULT 'planned',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  task_ids_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX roadmap_blocks_layer ON roadmap_blocks(layer_id, position);
`;
