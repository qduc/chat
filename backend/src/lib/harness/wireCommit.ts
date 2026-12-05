/**
 * What ChatForge has durably committed for a conversation, read back from SQLite.
 *
 * The wire output never invents an accepted fact: it asks the database what was
 * written, and takes the cursor (`headSeq`) and timestamp from those rows. Every
 * query joins `conversations` on `user_id`, so a turn can only read its own user's data.
 */
import { getDb } from '../../db/client.js';

export type CommittedMessage = {
  readonly id: string;
  /** The row's integer primary key, for joins. */
  readonly dbId: number;
  readonly seq: number;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly text: string;
  readonly status: string;
  /** For a tool message: the call it answers. */
  readonly callId: string | null;
  /** SQLite `updated_at`, as stored (UTC, `YYYY-MM-DD HH:MM:SS`). */
  readonly updatedAt: string;
};

export type CommittedToolCall = {
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: string;
  readonly messageId: string;
};

export type Commit = {
  readonly messages: readonly CommittedMessage[];
  readonly toolCalls: readonly CommittedToolCall[];
  /** Highest message `seq` in the conversation after this commit. */
  readonly headSeq: number;
  readonly occurredAt: string;
};

/** Reads committed rows; `fromSeq` is inclusive. Injectable so the output is testable without a database. */
export type CommitReader = (fromSeq: number) => Commit | null;

type MessageRow = {
  id: number;
  client_message_id: string | null;
  seq: number;
  role: string;
  content: string;
  status: string;
  updated_at: string;
  call_id: string | null;
};
type ToolCallRow = { id: string; message_id: number; tool_name: string; arguments: string };

const ROLES = new Set(['user', 'assistant', 'tool']);

/** `YYYY-MM-DD HH:MM:SS` (SQLite, UTC) to ISO-8601; anything else passes through. */
export function toIsoTimestamp(value: string): string {
  return /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
}

export function createCommitReader(conversationId: string, userId: string): CommitReader {
  return (fromSeq) => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT m.id, m.client_message_id, m.seq, m.role, m.content, m.status, m.updated_at,
                (SELECT o.tool_call_id FROM tool_outputs o WHERE o.message_id = m.id LIMIT 1) AS call_id
           FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE m.conversation_id = @conversationId AND c.user_id = @userId AND m.seq >= @fromSeq
          ORDER BY m.seq ASC`,
      )
      .all({ conversationId, userId, fromSeq }) as MessageRow[];
    const messages = rows
      .filter((row) => ROLES.has(row.role))
      .map<CommittedMessage>((row) => ({
        // The id the messages API returns: the client id when the row has one.
        id: row.client_message_id || String(row.id),
        dbId: row.id,
        seq: row.seq,
        role: row.role as CommittedMessage['role'],
        text: row.content ?? '',
        status: row.status,
        callId: row.call_id ?? null,
        updatedAt: row.updated_at,
      }));
    if (messages.length === 0) return null;
    const assistantIds = messages.filter((m) => m.role === 'assistant').map((m) => m.dbId);
    const toolCalls = assistantIds.length
      ? (db
          .prepare(
            `SELECT t.id, t.message_id, t.tool_name, t.arguments
               FROM tool_calls t JOIN conversations c ON c.id = t.conversation_id
              WHERE t.conversation_id = ? AND c.user_id = ?
                AND t.message_id IN (${assistantIds.map(() => '?').join(',')})
              ORDER BY t.message_id ASC, t.call_index ASC`,
          )
          .all(conversationId, userId, ...assistantIds) as ToolCallRow[])
      : [];
    const last = messages[messages.length - 1]!;
    return {
      messages,
      toolCalls: toolCalls.map((t) => ({
        callId: t.id,
        toolName: t.tool_name,
        arguments: t.arguments,
        messageId: String(t.message_id),
      })),
      headSeq: last.seq,
      occurredAt: toIsoTimestamp(last.updatedAt),
    };
  };
}
