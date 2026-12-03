import { pool } from './db.ts';

type ChatMessage = { role: 'user' | 'assistant'; content: string };

export const addMessage = async (id: string, message: ChatMessage) => {
  await pool.query(
      'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
      [id, message.role, message.content]
  )
}

export const getMessages = async (id: string) => {
  const { rows } = await pool.query<ChatMessage>(
      'SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY id',
      [id]
  )
  return rows;
}

export const isOwner = async (userId: string | null, conversationId: string) => {
  const { rows } = await pool.query('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [conversationId, userId]);
  return rows.length > 0;
}