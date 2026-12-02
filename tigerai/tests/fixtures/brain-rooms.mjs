// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft

// Only use this with a disposable test database. Keep existing rows and append-only guards.
export function installRoomLocalSequences(db) {
  const schema = db.prepare("SELECT type, sql FROM sqlite_schema WHERE tbl_name='room_messages' AND sql IS NOT NULL").all();
  const table = schema.find(({ type }) => type === "table").sql;
  db.exec(`
    ALTER TABLE room_messages RENAME TO global_room_messages;
    ${table.replace("seq INTEGER PRIMARY KEY AUTOINCREMENT", "seq INTEGER NOT NULL").replace(/\)\s*$/, ", PRIMARY KEY (room_id, seq))")};
    INSERT INTO room_messages SELECT * FROM global_room_messages;
    DROP TABLE global_room_messages;
  `);
  for (const { type, sql } of schema) {
    if (type !== "table") db.exec(sql);
  }
}

export function addBrainRoom(db, id, ownerId, members, groupId = null) {
  db.prepare("INSERT INTO rooms(id,name,owner_id,unit_id,created_at) VALUES (?,?,?,?,1)")
    .run(id, id, ownerId, groupId);
  for (const member of members) {
    db.prepare("INSERT INTO room_members VALUES (?,?,?,1)").run(id, member, ownerId);
  }
}

export function addBrainMessage(db, roomId, authorId, text, { kind = "human", ts = 1 } = {}) {
  const { seq } = db.prepare(`
    INSERT INTO room_messages(room_id,seq,author_id,text,ts,kind)
    SELECT ?,COALESCE(MAX(seq),0)+1,?,?,?,? FROM room_messages WHERE room_id=?
    RETURNING seq
  `).get(roomId, authorId, text, ts, kind, roomId);
  return { room_id: roomId, seq, text };
}
