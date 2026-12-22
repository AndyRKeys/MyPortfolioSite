/**
 * Tags shared by every Workspace app (#548). itemType is 'task', 'note',
 * 'snippet', 'bookmark' or 'routine', as workspace_item_tags allows.
 * Call these with the client of the transaction that saves or deletes the item.
 */

// Replaces an item's tags, creating any that don't exist yet.
// isSample (#616, dev seeding only) marks the tags this call CREATES as sample
// tags; a tag that already exists keeps its flag, so seeding never takes over
// one of the owner's tags.
export async function setItemTags(client, itemType, itemId, names, { isSample = false } = {}) {
  await clearItemTags(client, itemType, itemId);
  // One at a time in a fixed order, so two saves can't deadlock on each other's tags
  const ordered = [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  for (const name of ordered) {
    const { rows } = await client.query(
      `INSERT INTO workspace_tags (name, is_sample) VALUES ($1, $2)
       ON CONFLICT (lower(name)) DO UPDATE SET name = workspace_tags.name
       RETURNING id`,
      [name, isSample],
    );
    await client.query(
      `INSERT INTO workspace_item_tags (tag_id, item_type, item_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [rows[0].id, itemType, itemId],
    );
  }
}

export async function clearItemTags(client, itemType, itemId) {
  await client.query('DELETE FROM workspace_item_tags WHERE item_type = $1 AND item_id = $2', [itemType, itemId]);
}
