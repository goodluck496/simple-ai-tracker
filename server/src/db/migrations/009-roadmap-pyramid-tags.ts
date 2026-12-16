export const version = 9;
export const name = 'roadmap-pyramid-tags';
export const sql = String.raw`
ALTER TABLE roadmap_blocks ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
`;
