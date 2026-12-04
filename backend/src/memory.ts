import { pool } from './db.ts';

export const addMemory = async (userId: string, content: string, embedding: string) => {
  await pool.query(
      'INSERT INTO memories (user_id, content, embedding) VALUES ($1, $2, $3)',
      [userId, content, embedding]
  )
}

export const findMemory = async (userId: string, embedding: string) => {
  const { rows } = await pool.query<{ content: string; similarity: number }>(
      `SELECT content, 1 - (embedding <=> $2) AS similarity
       FROM memories WHERE user_id = $1 
       ORDER BY embedding <=> $2 LIMIT 8
      `,
      [userId, embedding]
  )
  return rows;
}
